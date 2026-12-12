// The approve step's write and the prep-only kick (plan Task 10; spec 6.1, 7).
//
// recordApprovalChoice runs right after the status write, inside the 60 s `ready_at` window (which exists only so the choice is
// written before the cron classifies): the SA's McDo status and
// (for a held type) McDo type go onto the UNLOCKED send row through `mcdo_transition`, then `invalidate_mcdo_sends` bumps
// `input_rev` so nothing prepared for the old inputs is sent. Locked rows (sent / duplicate / uncertain, or a send in
// flight) never move. A UIR with no send row (not McDo) records nothing. Nothing here may block an approval.
//
// kickPrep classifies (without waiting for `ready_at`: the choice is already written) and AI-prepares ONLY the given UIRs, inside the approving request's own time budget. It never
// sends: this module imports neither the sender nor the forms client. Rows it cannot finish wait for the next cron run.
// Logs: constant messages + Error objects only (h14).
import 'server-only'

import { createAdminClient } from '@/lib/supabase/admin'
import { selectAllInChunks } from '@/lib/supabase/chunked-in'
import { runAiPresend } from './ai-presend'
import { aiSuggestionsAvailable, requestMcdoTypeSuggestion } from './ai-type-suggest'
import { classifyReceived, type ClassifyDeps, type SuggestionBudget } from './classify'
import { resolveQuestions, typeQuestion } from './definition'
import { createLoader } from './load'
import { isHeldType } from './mapping'
import { appSettingsIo, recordSuggestionBackstop, suggestionsOpen, type SuggestionSettingsIo } from './suggestion-gate'
import { LOCKED_STATES, MCDO_COLOURS, type McdoStatus, type SendState } from './types'

export type ApprovalChoice = { status: McdoStatus | null; mcdoType: string | null }

export type ApprovalRow = { uirId: string; state: SendState | string; inputRev: number }

/** Everything that touches the send tables; the default implementation is service-role Supabase. Tests pass a fake. */
export interface ApprovalStore {
  sendRows(uirIds: string[]): Promise<ApprovalRow[]>
  /** The live McDo type choices of the four colours; null when the form definition cannot be read. */
  liveTypes(): Promise<Set<string> | null>
  /** Of these UIRs, the ones whose type is held (no active mapping): the only ones an SA's McDo type may be stored for. */
  heldTypeIds(uirIds: string[]): Promise<Set<string>>
  /** `mcdo_transition` received -> received with the patch, expecting (state, input_rev). False = the row moved on. */
  transition(args: { uirId: string; expectedRev: number; patch: Record<string, unknown>; actor: string }): Promise<boolean>
  /** `invalidate_mcdo_sends` for these ids (bumps `input_rev`, recomputes chains). */
  invalidate(uirIds: string[]): Promise<number>
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function createApprovalStore(client: any = createAdminClient()): ApprovalStore {
  return {
    async sendRows(uirIds) {
      const rows = await selectAllInChunks<{ uir_id: string; state: string; input_rev: number | string }>(
        uirIds,
        (chunk) => client.from('uir_mcdo_sends').select('uir_id, state, input_rev').in('uir_id', chunk),
        { tiebreak: 'uir_id' },
      )
      return rows.map((r) => ({ uirId: r.uir_id, state: r.state, inputRev: Number(r.input_rev) }))
    },

    async liveTypes() {
      const def = await createLoader(client).definition()
      if (!def) return null
      const resolved = resolveQuestions(def.definition)
      if (!resolved.ok) return null
      return new Set(MCDO_COLOURS.flatMap((c) => typeQuestion(resolved.q, c).choices))
    },

    async heldTypeIds(uirIds) {
      const loader = createLoader(client)
      const [mappings, facts] = await Promise.all([loader.mappings(), loader.uirFacts(uirIds)])
      return new Set(uirIds.filter((id) => {
        const f = facts.get(id)
        return !!f && isHeldType(f.riskCategory, f.incidentType, mappings)
      }))
    },

    async transition({ uirId, expectedRev, patch, actor }) {
      const { data, error } = await client.rpc('mcdo_transition', {
        p_uir: uirId,
        p_expected_state: ['received'],
        p_expected_input_rev: expectedRev,
        p_to: 'received',
        p_patch: patch,
        p_actor: actor,
        p_source: 'sa',
        p_reason: 'approval_choice',
      })
      if (error) throw Object.assign(new Error('mcdo-form approval transition failed'), { code: (error as { code?: string }).code })
      return data === true
    },

    async invalidate(uirIds) {
      const { data, error } = await client.rpc('invalidate_mcdo_sends', {
        p_uir_ids: uirIds,
        p_detachment_id: null,
        p_our_type: null,
        p_reason: 'approval_choice',
      })
      if (error) throw Object.assign(new Error('mcdo-form approval invalidate failed'), { code: (error as { code?: string }).code })
      return Number(data ?? 0)
    },
  }
}

const isLocked = (state: string): boolean => (LOCKED_STATES as readonly string[]).includes(state)

/**
 * Write the SA's choice onto the unlocked send rows of `uirIds`. Never throws. `recorded` = rows written, `skipped` = rows
 * with a send row that were locked or had moved on, `failed` (set only when the write threw) = ids whose choice could not be written (the kick must
 * leave those to the cron). An empty choice writes nothing (a re-approval keeps the earlier pick).
 */
export async function recordApprovalChoice(
  uirIds: string[],
  choice: ApprovalChoice,
  actor: string,
  deps: { store?: ApprovalStore } = {},
): Promise<{ recorded: number; skipped: number; failed?: string[] }> {
  const result: { recorded: number; skipped: number; failed?: string[] } = { recorded: 0, skipped: 0 }
  if (uirIds.length === 0 || (!choice.status && !choice.mcdoType)) return result
  try {
    const store = deps.store ?? createApprovalStore()

    let mcdoType = choice.mcdoType?.trim() || null
    if (mcdoType) {
      const live = await store.liveTypes()
      if (!live || !live.has(mcdoType)) mcdoType = null // not a live choice: ignored, never an error
    }
    const statusPatch: Record<string, unknown> = choice.status ? { mcdo_status: choice.status, status_source: 'sa' } : {}
    if (!choice.status && !mcdoType) return result

    // The type is an override that beats the admin's mapping, so it is stored only for a UIR whose type is held (the picker case);
    // a crafted form for a mapped type is ignored here, server-side.
    const heldIds = mcdoType ? await store.heldTypeIds(uirIds) : new Set<string>()

    const rows = await store.sendRows(uirIds)
    const written: string[] = []
    for (const row of rows) {
      const patch = mcdoType && heldIds.has(row.uirId) ? { ...statusPatch, override_mcdo_type: mcdoType, override_by: actor } : statusPatch
      if (Object.keys(patch).length === 0) continue
      if (isLocked(row.state) || row.state !== 'received') {
        result.skipped += 1
        continue
      }
      if (await store.transition({ uirId: row.uirId, expectedRev: row.inputRev, patch, actor })) written.push(row.uirId)
      else result.skipped += 1
    }
    if (written.length > 0) await store.invalidate(written)
    result.recorded = written.length
    return result
  } catch (error) {
    console.error('[mcdo-form] approval choice failed', { error })
    result.failed = [...uirIds]
    return result
  }
}

/** The dashboard segment allows 60 s for the action and its `after()`; 45 s leaves room to answer and clean up. */
export const KICK_BUDGET_MS = 45_000
/** Model calls a single kick may make (one approving request; the rest waits for the cron). */
const KICK_MAX_CALLS = 20

export type KickDeps = {
  classify?: (args: { limit: number; uirIds: string[]; nowIso: string; ignoreReadyAt?: boolean }, deps?: ClassifyDeps) => Promise<unknown>
  presend?: (args: { uirIds: string[]; maxCalls: number; deadline: number }) => Promise<unknown>
  now?: () => number
  /** Defaults to `aiSuggestionsAvailable`: the same read-only "could a suggestion be reserved now" check the sender makes once per run. */
  suggestionsAvailable?: () => Promise<boolean>
  /** app_settings access for the 30-minute "ask nobody" time. Defaults to the service-role client. */
  settings?: SuggestionSettingsIo
}

/**
 * Classify and AI-prepare only `uirIds` (whose approval choice is already written), never beyond `requestStartedAt + 45 s`. Prepared rows reach `queued`; the sender
 * (cron, every minute) is the only thing that ever sends. Never throws.
 *
 * Type suggestions in the classify step carry the sender's guards (./suggestion-gate): none are asked while the preflight says no
 * (paused budget, a recent 'not_attempted', any failed read), at most KICK_MAX_CALLS are asked, and none starts with less than the
 * classifier's minimum of the 45 s left. A 'not_attempted' answer records the 30-minute backstop, once.
 */
export async function kickPrep(uirIds: string[], requestStartedAt: number, deps: KickDeps = {}): Promise<void> {
  if (uirIds.length === 0) return
  const now = deps.now ?? Date.now
  const deadline = requestStartedAt + KICK_BUDGET_MS
  const classify = deps.classify ?? ((a, d) => classifyReceived(a, d))
  const presend = deps.presend ?? ((a) => runAiPresend(a))
  const settings = deps.settings ?? appSettingsIo(now)

  if (now() >= deadline) return
  const budget: SuggestionBudget = { remaining: Math.min(uirIds.length, KICK_MAX_CALLS), deadlineAt: deadline, now, skipped: 0 }
  // suggestionsOpen never throws: a failed read or an unavailable budget means no asks (remaining 0), never a failed kick.
  if (!(await suggestionsOpen(settings, now, deps.suggestionsAvailable ?? aiSuggestionsAvailable))) budget.remaining = 0
  try {
    await classify(
      { limit: uirIds.length, uirIds, nowIso: new Date(now()).toISOString(), ignoreReadyAt: true },
      { requestTypeSuggestion: requestMcdoTypeSuggestion, suggestionBudget: budget },
    )
  } catch (error) {
    console.error('[mcdo-form] kick classify failed', { error })
  }
  if (budget.unavailable) await recordSuggestionBackstop(settings, now)
  if (now() >= deadline) return
  try {
    await presend({ uirIds, maxCalls: Math.min(uirIds.length, KICK_MAX_CALLS), deadline })
  } catch (error) {
    console.error('[mcdo-form] kick pre-send failed', { error })
  }
}
