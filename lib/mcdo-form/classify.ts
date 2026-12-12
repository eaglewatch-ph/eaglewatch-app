// The McDo classifier (plan Task 8; spec D1-D20): turns `received` rows into `held` / `skipped_repeat` /
// `awaiting_ai`, re-checks `held` rows (the hold sweep), and recomputes repeat chains.
//
// Every write is an RPC with the expected (state, input_rev): `mcdo_transition` and `mcdo_apply_chain_decisions`.
// A stale expectation writes nothing (the RPC returns false / skips the row), so a UIR edited while we think is
// simply re-read on the next pass. Nothing here sends anything. Logs: constant messages + ids/enums only (h14).
import 'server-only'

import { createHash, randomUUID } from 'node:crypto'
import { phtDateOf } from '@/lib/datetime/pht'
import { createAdminClient } from '@/lib/supabase/admin'
import { resolveQuestions, type ResolvedQuestions } from './definition'
import { incidentPht, type IncidentPht } from './incident-time'
import { LeaseLostError } from './lease-lost'
import { createLoader, type ChainMemberRow, type McdoClient, type McdoLoader, type UirFacts } from './load'
import { resolveMcdoType, type MappingRow, type ResolvedType } from './mapping'
import { buildAnswers, type PayloadStore } from './payload'
import { decideChains, type ChainAnchor, type ChainDecision, type ChainMember } from './repeats'
import { HOLD_REASONS, type HoldReason, type SendRow, type SendState } from './types'

/**
 * A run-wide allowance for the model calls behind type suggestions. One sender run lives inside a 60 s function and a 120 s lease,
 * so the classifier may not ask for every newly held row: the cap, the run deadline and the lease are all enforced here. A row that
 * is skipped simply has no suggestion (the admin picks its type by hand); it is counted in `skipped`.
 */
export type SuggestionBudget = {
  /** Calls still allowed in this run. */
  remaining: number
  /** Epoch ms the run must be done by. */
  deadlineAt: number
  now: () => number
  /** Called before each call so a long step cannot let the lease lapse (throws when it is lost). */
  renew?: () => Promise<void>
  /** Suggestions not asked for because the cap or the deadline was reached. */
  skipped: number
  /** Set when a suggestion came back `'not_attempted'` (no model call was possible): the sender then remembers it, so a mismatch
   *  between its read-only check and the real reservation can never repeat the stamp / un-stamp pair every run. */
  unavailable?: boolean
}

/** The budget's lease renew failed (not a clean "lease lost"): the suggestion step ends rather than counting a row error. */
class SuggestionRenewError extends Error {
  constructor(cause: unknown) {
    super('The McDo sender lease could not be renewed', { cause })
    this.name = 'SuggestionRenewError'
  }
}

/** Less than this left of the run: ask for no further suggestion. */
export const SUGGESTION_MIN_TIME_LEFT_MS = 15_000
/** A call must be over this long before the run deadline, so the sending that follows keeps its time. */
export const SUGGESTION_TAIL_MS = 10_000
/** The held sweep stops taking rows when less than this is left of the run, so the send step that follows keeps its time
 *  (a POST needs 15 s plus the gap before it). The rows left over are the oldest-checked, so the next sweep starts with them. */
export const SWEEP_MIN_TIME_LEFT_MS = 25_000
const SUGGESTION_MAX_CALL_MS = 20_000

export type ClassifyDeps = {
  /** Service-role client; only `.rpc` is used here (reads go through the loader). Defaults to `createAdminClient()`. */
  client?: McdoClient
  /** Reads. Defaults to the service-role loader over `client`. */
  loader?: McdoLoader
  /**
   * Ask for an AI type suggestion for a UIR that just became `held_type`. The real `suggestMcdoType` is wired in by the
   * caller (ai-type-suggest.ts); the default does nothing. Failures here never fail the classification. It answers `'not_attempted'`
   * when no model call could be made at all (budget paused, no choices): the row's ask stamp is then cleared and no further ask is
   * made in this run. A failed or timed-out call keeps the stamp.
   */
  requestTypeSuggestion?: (uirId: string, opts?: { timeoutMs: number; maxRetries: number }) => Promise<void | 'not_attempted'>
  /** Caps the suggestion calls of one run (and bounds each call by the run deadline). Without it every new held_type row is asked. */
  suggestionBudget?: SuggestionBudget
}

export type ClassifyResult = {
  /** Rows looked at. */
  considered: number
  held: number
  skippedRepeat: number
  /** Rows moved to `skipped_franchise` (their post is classified franchise). */
  skippedFranchise: number
  awaitingAi: number
  /** Held rows that stayed held (sweep only): holds re-checked, row kept. */
  stillHeld: number
  /** Rows left alone because their repeat chain is not decided yet (processDirtyChains settles them). */
  waitingForChain: number
  /** `mcdo_transition` answered false: the row moved on since we read it. Nothing was written. */
  stale: number
  /** Rows whose UIR could not be read. */
  missing: number
  errors: number
  /** Nothing was classified because a prerequisite is missing. */
  blocked: null | 'no_settings' | 'no_definition' | 'definition_unresolved'
}

const emptyResult = (): ClassifyResult => ({
  considered: 0,
  held: 0,
  skippedRepeat: 0,
  skippedFranchise: 0,
  awaitingAi: 0,
  stillHeld: 0,
  waitingForChain: 0,
  stale: 0,
  missing: 0,
  errors: 0,
  blocked: null,
})

// ---------------------------------------------------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------------------------------------------------

/**
 * Fingerprint of everything about the McDo store that goes into the payload. The sender recomputes it from the live
 * store and `mcdo_send_begin_attempt` refuses when it differs from the value stored here (a store edit after classify
 * must not send stale answers).
 */
export function storeHash(store: PayloadStore | null): string {
  const s = store
  return createHash('sha256')
    .update(JSON.stringify(s ? [s.region, s.pc, s.storeCode, s.storeName, s.rgmName, s.closedAtIso] : null))
    .digest('hex')
}

const HOLD_ORDER = new Map(HOLD_REASONS.map((r, i) => [r, i]))
const sortHolds = (holds: Iterable<HoldReason>): HoldReason[] =>
  [...new Set(holds)].sort((a, b) => (HOLD_ORDER.get(a) ?? 0) - (HOLD_ORDER.get(b) ?? 0))

export type Evaluation = {
  holds: HoldReason[]
  type: ResolvedType
  incident: IncidentPht
}

/**
 * Every reason this row cannot be sent right now. Pure: no I/O, no clock (`todayPht` is an input).
 * A type hold does not hide the store/time holds: the dry build runs with a placeholder TYPE so all reasons show together.
 * `ai_failed` is sticky: only an explicit "send without tidy-up" releases it, never a sweep.
 */
export function evaluateSend(args: {
  row: SendRow
  facts: UirFacts
  q: ResolvedQuestions
  mappings: readonly MappingRow[]
  todayPht: string
}): Evaluation {
  const { row, facts, q, mappings, todayPht } = args
  const type = resolveMcdoType(
    { ourColour: facts.riskCategory, ourType: facts.incidentType, overrideMcdoType: row.override_mcdo_type },
    mappings,
    q,
  )
  const incident = incidentPht(facts.incidentDateIso, facts.whenText, facts.filedAtIso)

  const mcdoColour = type.ok ? type.mcdoColour : 'red'
  const mcdoType = type.ok ? type.mcdoType : (q.typeRed.choices[0] ?? '')
  const built = buildAnswers(
    {
      filedAtIso: facts.filedAtIso,
      incident,
      todayPht,
      store: facts.store,
      noStoreHold: facts.roving ? 'no_roving_pick' : 'no_store_link',
      mcdoColour,
      mcdoType,
      texts: facts.texts,
      guardFullName: facts.guardFullName,
      // The dry build only needs a status that resolves; the real one is computed at payload build time (D5).
      status:
        row.status_source === 'sa' && row.mcdo_status
          ? { source: 'sa', value: row.mcdo_status }
          : { source: 'rule', ongoing: type.ok ? type.ongoing : false, caseClosed: type.ok ? type.caseClosed : false, isUpdate: row.is_update, chainOpenUntil: null },
    },
    q,
  )

  const holds = new Set<HoldReason>(built.ok ? [] : built.holds)
  if (!type.ok) holds.add(type.hold)
  if (row.state === 'held' && row.ai_failures >= 2 && row.hold_reasons.includes('ai_failed')) holds.add('ai_failed')
  return { holds: sortHolds(holds), type, incident }
}

const anchorOf = (m: ChainMemberRow): ChainAnchor | null => {
  if (m.state === 'sent') return 'sent'
  if (m.state === 'skipped_duplicate') return 'duplicate'
  if (m.state === 'uncertain') return 'uncertain'
  if (m.forceSend) return 'forced'
  switch (m.receiptSource) {
    case 'sent':
      return 'sent'
    case 'duplicate':
      return 'duplicate'
    case 'manual':
    case 'import_resolved':
      return 'manual'
    default:
      return null
  }
}

export type ChainDecisionJson = {
  uir_id: string
  expected_state: SendState
  expected_input_rev: number
  to_state?: SendState
  patch: Record<string, unknown>
}

/** States whose rows a chain decision may touch (locked and in-flight rows are anchors or untouchable). */
const DECIDABLE: readonly SendState[] = ['received', 'held', 'skipped_repeat', 'awaiting_ai', 'queued']

/**
 * Turn `decideChains` output into `mcdo_apply_chain_decisions` entries. Only rows that actually change are emitted
 * (state, chain fields, or a row that never had a generation), so a re-run over a settled chain writes nothing.
 * - send  : a `skipped_repeat` row whose anchor vanished goes back to `received` (the classifier takes it from there)
 * - repeat: an `awaiting_ai`/`queued` row that now has an earlier sender becomes `skipped_repeat`, AI fields cleared
 * - held / fixed / the rest: chain bookkeeping only, state kept
 */
export function buildChainDecisions(members: readonly ChainMemberRow[]): { decisions: ChainDecisionJson[]; computed: Map<string, ChainDecision> } {
  const computed = decideChains(
    members.map(
      (m): ChainMember => ({
        uirId: m.uirId,
        incidentDay: m.incidentDay,
        filedAt: m.filedAt,
        anchor: anchorOf(m),
        held: m.state === 'held',
        eligible: m.state !== 'not_eligible',
      }),
    ),
  )
  const decisions: ChainDecisionJson[] = []
  for (const m of members) {
    const d = computed.get(m.uirId)
    if (!d || !DECIDABLE.includes(m.state)) continue

    let toState: SendState = m.state
    const patch: Record<string, unknown> = {
      chain_first_uir_id: d.firstUirId,
      is_update: d.isUpdate,
      repeat_of_uir_id: d.repeatOf,
    }
    if (d.decision === 'send' && m.state === 'skipped_repeat') toState = 'received'
    if (d.decision === 'repeat' && (m.state === 'awaiting_ai' || m.state === 'queued')) {
      toState = 'skipped_repeat'
      Object.assign(patch, { ai_tidy: null, ai_op_id: null, prepared_input_rev: null, next_attempt_at: null, last_error_code: null })
    }

    const unchanged =
      toState === m.state &&
      m.chainGeneration !== null &&
      m.chainFirstUirId === d.firstUirId &&
      m.isUpdate === d.isUpdate &&
      m.repeatOfUirId === d.repeatOf
    if (unchanged) continue

    decisions.push({
      uir_id: m.uirId,
      expected_state: m.state,
      expected_input_rev: m.inputRev,
      ...(toState !== m.state ? { to_state: toState } : {}),
      patch,
    })
  }
  return { decisions, computed }
}

// ---------------------------------------------------------------------------------------------------------------------
// Shared plumbing
// ---------------------------------------------------------------------------------------------------------------------

type Env = {
  client: McdoClient
  loader: McdoLoader
  q: ResolvedQuestions
  mappings: MappingRow[]
  mappingVersion: number
  definitionHash: string | null
  todayPht: string
  requestTypeSuggestion?: ClassifyDeps['requestTypeSuggestion']
  suggestionBudget?: SuggestionBudget
  /** Set once a suggestion came back `'not_attempted'`: no further asks in this call (a budget-less caller has no `remaining` to zero). */
  suggestionsUnavailable?: boolean
}

async function prepareEnv(deps: ClassifyDeps, nowIso: string): Promise<{ env: Env } | { blocked: NonNullable<ClassifyResult['blocked']> }> {
  const loader = deps.loader ?? createLoader(deps.client)
  const client = deps.client ?? createAdminClient()
  const [settings, definition] = await Promise.all([loader.settings(), loader.definition()])
  if (!settings) return { blocked: 'no_settings' }
  if (!definition) return { blocked: 'no_definition' }
  const resolved = resolveQuestions(definition.definition)
  if (!resolved.ok) return { blocked: 'definition_unresolved' }
  return {
    env: {
      client,
      loader,
      q: resolved.q,
      mappings: await loader.mappings(),
      mappingVersion: settings.mappingVersion,
      definitionHash: definition.hash,
      todayPht: phtDateOf(nowIso),
      requestTypeSuggestion: deps.requestTypeSuggestion,
      suggestionBudget: deps.suggestionBudget,
    },
  }
}

/** Run one RPC; a PostgREST error is logged with its code only and returned as `ok: false`. */
async function callRpc(client: McdoClient, fn: string, args: Record<string, unknown>, uirId?: string): Promise<{ ok: boolean; data: unknown }> {
  const { data, error } = await client.rpc(fn, args)
  if (error) {
    console.error('[mcdo-form] rpc failed', { kind: fn, uirId, code: (error as { code?: string }).code })
    return { ok: false, data: null }
  }
  return { ok: true, data }
}

async function bumpChain(env: Env, group: string | null): Promise<void> {
  if (!group) return
  await callRpc(env.client, 'mcdo_bump_chain_dirty', { p_group: group })
}

/** True while a chain row has no decision for the CURRENT chain contents. */
function chainUndecided(row: SendRow, markers: Map<string, number>): boolean {
  if (!row.chain_group) return false
  if (row.chain_generation === null) return true
  const marker = markers.get(row.chain_group)
  return marker !== undefined && marker > row.chain_generation
}

type Outcome = 'held' | 'skippedRepeat' | 'skippedFranchise' | 'awaitingAi' | 'stillHeld' | 'waitingForChain' | 'stale' | 'missing' | 'error'

async function classifyRow(args: {
  env: Env
  row: SendRow
  facts: UirFacts | undefined
  markers: Map<string, number>
  nowIso: string
  source: 'classifier' | 'sweep'
  groupsToBump: Set<string>
}): Promise<Outcome> {
  const { env, row, facts, markers, nowIso, source, groupsToBump } = args
  if (!facts) return 'missing'

  const { holds } = evaluateSend({ row, facts, q: env.q, mappings: env.mappings, todayPht: env.todayPht })
  const fromHeld = row.state === 'held'

  let to: SendState
  let patch: Record<string, unknown>
  let outcome: Outcome

  if (facts.franchise) {
    // Belt and braces for a row reached through the normal batch: a franchise post's report is never sent (settleFranchise decides first).
    to = 'skipped_franchise'
    patch = { hold_reasons: [], held_checked_at: null }
    outcome = 'skippedFranchise'
  } else if (holds.length > 0) {
    to = 'held'
    // A held row whose holds did not change re-sends only held_checked_at: mcdo_transition writes no audit event for that patch
    // alone, so a periodic re-check does not add an immutable event per held UIR. Changed holds, or a row entering held, say so.
    const sameHolds = fromHeld && sortHolds(row.hold_reasons).join(',') === holds.join(',')
    patch = sameHolds ? { held_checked_at: nowIso } : { hold_reasons: holds, held_checked_at: nowIso }
    outcome = fromHeld ? 'stillHeld' : 'held'
  } else if (chainUndecided(row, markers)) {
    // Wait for processDirtyChains; make sure a marker exists so it will be looked at.
    if (row.chain_generation === null && !markers.has(row.chain_group as string)) groupsToBump.add(row.chain_group as string)
    return 'waitingForChain'
  } else if (row.chain_group && !row.force_send && row.repeat_of_uir_id) {
    to = 'skipped_repeat'
    patch = { hold_reasons: [], held_checked_at: null }
    outcome = 'skippedRepeat'
  } else {
    to = 'awaiting_ai'
    patch = {
      hold_reasons: [],
      held_checked_at: null,
      ai_tidy: 'pending',
      ai_op_id: randomUUID(),
      prepared_input_rev: row.input_rev,
      mapping_version: env.mappingVersion,
      store_hash: storeHash(facts.store),
      definition_hash: env.definitionHash,
    }
    outcome = 'awaitingAi'
  }

  const res = await callRpc(
    env.client,
    'mcdo_transition',
    {
      p_uir: row.uir_id,
      p_expected_state: [row.state],
      p_expected_input_rev: row.input_rev,
      p_to: to,
      p_patch: patch,
      p_actor: null,
      p_source: source,
      p_reason: to === 'held' ? 'holds' : to === 'skipped_repeat' ? 'repeat' : to === 'skipped_franchise' ? 'franchise' : 'ready',
    },
    row.uir_id,
  )
  if (!res.ok) return 'error'
  if (res.data !== true) return 'stale'

  // A row entering or leaving `held` changes who can be a chain's sender: recompute the chain.
  if (row.chain_group && ((to === 'held') !== fromHeld)) groupsToBump.add(row.chain_group)

  // Ask for an AI type suggestion when held_type is NEW for this row, or when this hold was never asked about (a run budget or
  // deadline skipped it: the sweep asks it later). `ai_type_asked_at` is stamped before each ask, so a row that WAS asked
  // (answer failed or empty) is never re-asked every sweep for the same hold.
  if (
    to === 'held' &&
    holds.includes('held_type') &&
    (!row.hold_reasons.includes('held_type') || !row.ai_type_asked_at) &&
    !row.ai_suggested_type &&
    !row.override_mcdo_type &&
    env.requestTypeSuggestion &&
    !env.suggestionsUnavailable
  ) {
    const budget = env.suggestionBudget
    let opts: { timeoutMs: number; maxRetries: number } | undefined
    const left = budget ? budget.deadlineAt - budget.now() : 0
    if (budget) {
      if (budget.remaining <= 0 || left < SUGGESTION_MIN_TIME_LEFT_MS) {
        budget.skipped++ // not asked and not stamped: a later sweep asks it
        return outcome
      }
    }
    // Renew the lease BEFORE the stamp: a lost lease (or a failed renew) must stop the run with this row still unasked, never leave
    // it stamped as asked with no ask made. Outside the ask's try; classifyBatch lets these two errors out.
    if (budget?.renew) {
      try {
        await budget.renew()
      } catch (error) {
        throw error instanceof LeaseLostError ? error : new SuggestionRenewError(error)
      }
    }
    // Record the ask BEFORE the call (a crash or a timeout must not make the next sweep ask again). The stamp is a
    // same-state transition guarded by input_rev, so a row that moved on since the read is not asked.
    const stamp = await callRpc(
      env.client,
      'mcdo_transition',
      {
        p_uir: row.uir_id,
        p_expected_state: ['held'],
        p_expected_input_rev: row.input_rev,
        p_to: 'held',
        p_patch: { ai_type_asked_at: nowIso },
        p_actor: null,
        p_source: source,
        p_reason: 'ai_type_asked',
      },
      row.uir_id,
    )
    if (!stamp.ok || stamp.data !== true) return outcome
    if (budget) {
      budget.remaining--
      opts = { timeoutMs: Math.min(SUGGESTION_MAX_CALL_MS, left - SUGGESTION_TAIL_MS), maxRetries: 0 }
    }
    let attempt: void | 'not_attempted'
    try {
      attempt = await (opts ? env.requestTypeSuggestion(row.uir_id, opts) : env.requestTypeSuggestion(row.uir_id))
    } catch (error) {
      console.error('[mcdo-form] type suggestion failed', { uirId: row.uir_id, error })
      return outcome // attempted (failed or timed out): the stamp stays so the row is not re-asked every run
    }
    if (attempt === 'not_attempted') {
      // No model call was possible (budget paused, no choices): give the ask back so a later run really asks this row, and ask
      // nobody else this run. Same guarded transition and patch allowlist that set the stamp.
      env.suggestionsUnavailable = true
      if (budget) {
        budget.remaining = 0
        budget.unavailable = true
      }
      await callRpc(
        env.client,
        'mcdo_transition',
        {
          p_uir: row.uir_id,
          p_expected_state: ['held'],
          p_expected_input_rev: row.input_rev,
          p_to: 'held',
          p_patch: { ai_type_asked_at: null },
          p_actor: null,
          p_source: source,
          p_reason: 'ai_type_asked_cleared',
        },
        row.uir_id,
      )
    }
  }
  return outcome
}

async function classifyBatch(args: {
  env: Env
  rows: SendRow[]
  nowIso: string
  source: 'classifier' | 'sweep'
}): Promise<ClassifyResult> {
  const { env, rows, nowIso, source } = args
  const result = emptyResult()
  result.considered = rows.length
  if (rows.length === 0) return result

  const facts = await env.loader.uirFacts(rows.map((r) => r.uir_id))
  const groups = [...new Set(rows.map((r) => r.chain_group).filter((g): g is string => !!g))]
  const markers = await env.loader.dirtyMarkers(groups)
  const groupsToBump = new Set<string>()

  try {
    for (const row of rows) {
      if (source === 'sweep' && env.suggestionBudget && env.suggestionBudget.deadlineAt - env.suggestionBudget.now() < SWEEP_MIN_TIME_LEFT_MS) break
      let outcome: Outcome
      try {
        outcome = await classifyRow({ env, row, facts: facts.get(row.uir_id), markers, nowIso, source, groupsToBump })
      } catch (error) {
        // A lost lease ends the run (the sender's step() rethrows it); a failed renew ends the step. Neither is a row error.
        if (error instanceof LeaseLostError || error instanceof SuggestionRenewError) throw error
        console.error('[mcdo-form] classify failed', { uirId: row.uir_id, error })
        outcome = 'error'
      }
      if (outcome === 'error') result.errors++
      else result[outcome]++
    }
  } finally {
    // Transitions already committed must not lose their chain invalidation when the batch ends early (lost lease, failed renew):
    // a later sweep sees held -> held and would never re-add the group. The marker upsert is idempotent and safe after a lost lease.
    await flushChainBumps(env, groupsToBump)
  }
  return result
}

/**
 * Move `received` / `held` rows of franchise posts to `skipped_franchise` BEFORE the form-dependent classification, so a missing or
 * unreadable corporate form definition (or 200 older corporate rows at the head of the queue) can never keep a known franchise report
 * out of the decision. Each row is confirmed against its live facts (the effective post) and moved by one guarded `mcdo_transition`.
 */
export async function settleFranchise(args: {
  loader: McdoLoader
  client: McdoClient
  nowIso: string
  source: 'classifier' | 'sweep'
  limit: number
}): Promise<{ moved: number }> {
  const { loader, client, source } = args
  const rows = await loader.franchiseCandidates({ limit: args.limit })
  if (rows.length === 0) return { moved: 0 }
  const facts = await loader.uirFacts(rows.map((r) => r.uir_id))
  const groupsToBump = new Set<string>()
  let moved = 0
  for (const row of rows) {
    if (!facts.get(row.uir_id)?.franchise) continue
    const res = await callRpc(
      client,
      'mcdo_transition',
      {
        p_uir: row.uir_id,
        p_expected_state: [row.state],
        p_expected_input_rev: row.input_rev,
        p_to: 'skipped_franchise',
        p_patch: { hold_reasons: [], held_checked_at: null },
        p_actor: null,
        p_source: source,
        p_reason: 'franchise',
      },
      row.uir_id,
    )
    if (!res.ok || res.data !== true) continue
    moved++
    // A row leaving `held` changes who can be a chain's sender: recompute the chain (as classifyRow does).
    if (row.chain_group && row.state === 'held') groupsToBump.add(row.chain_group)
  }
  for (const g of groupsToBump) {
    try {
      await callRpc(client, 'mcdo_bump_chain_dirty', { p_group: g })
    } catch (error) {
      console.error('[mcdo-form] chain bump failed', { kind: 'mcdo_bump_chain_dirty', error })
    }
  }
  return { moved }
}

/** Mark every queued chain dirty. One failing bump never stops the others, and never replaces an error already in flight. */
async function flushChainBumps(env: Env, groups: Set<string>): Promise<void> {
  for (const g of groups) {
    try {
      await bumpChain(env, g)
    } catch (error) {
      console.error('[mcdo-form] chain bump failed', { kind: 'mcdo_bump_chain_dirty', error })
    }
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------------------------------------------------

/**
 * Classify `received` rows whose 60 s approval window has passed (or only `uirIds` among them): holds, repeat chains,
 * then `awaiting_ai`. Rows in an undecided chain are left for `processDirtyChains` (run it first).
 * `ignoreReadyAt` (only with `uirIds`) classifies those rows without waiting for `ready_at`: used solely by the approving
 * request's kick, after the SA's McDo choice is written. The cron never sets it.
 */
export async function classifyReceived(
  args: { limit: number; uirIds?: string[]; nowIso: string; ignoreReadyAt?: boolean },
  deps: ClassifyDeps = {},
): Promise<ClassifyResult> {
  // Franchise first (cron only: a scoped approval kick relies on classifyRow's own franchise branch and runs no global sweep).
  let moved = 0
  if (!args.uirIds) {
    const loader = deps.loader ?? createLoader(deps.client)
    moved = (await settleFranchise({ loader, client: deps.client ?? createAdminClient(), nowIso: args.nowIso, source: 'classifier', limit: 200 })).moved
    deps = { ...deps, loader }
  }
  const prepared = await prepareEnv(deps, args.nowIso)
  if ('blocked' in prepared) return { ...emptyResult(), skippedFranchise: moved, blocked: prepared.blocked }
  const { env } = prepared
  const rows = await env.loader.receivedSends({
    limit: args.limit,
    uirIds: args.uirIds,
    nowIso: args.nowIso,
    ignoreReadyAt: !!args.uirIds && args.ignoreReadyAt === true,
  })
  const result = await classifyBatch({ env, rows, nowIso: args.nowIso, source: 'classifier' })
  result.skippedFranchise += moved
  return result
}

/**
 * Re-check held rows, oldest `held_checked_at` first (never-checked first). Every hold reason is re-evaluated from live
 * data, so it covers a mapping change, a store edit (RGM, PC, closure, link), a form change and a time fix alike.
 * A row with no holds left goes on to `awaiting_ai` / `skipped_repeat`; `ai_failed` holds stay (explicit release only).
 */
export async function sweepHeld(args: { limit?: number; nowIso?: string } = {}, deps: ClassifyDeps = {}): Promise<ClassifyResult> {
  const nowIso = args.nowIso ?? new Date().toISOString()
  const loader = deps.loader ?? createLoader(deps.client)
  const { moved } = await settleFranchise({ loader, client: deps.client ?? createAdminClient(), nowIso, source: 'sweep', limit: 500 })
  const prepared = await prepareEnv({ ...deps, loader }, nowIso)
  if ('blocked' in prepared) return { ...emptyResult(), skippedFranchise: moved, blocked: prepared.blocked }
  const { env } = prepared
  const rows = await env.loader.heldSends({ limit: args.limit ?? 500 })
  const result = await classifyBatch({ env, rows, nowIso, source: 'sweep' })
  result.skippedFranchise += moved
  return result
}

/**
 * Spend leftover suggestion budget on `held_type` rows that were never asked (a run budget or deadline skipped them), oldest
 * first, so they do not wait for the 10-minute sweep alone. One small bounded query, and only when this run has budget and time left;
 * the rows go through the same hold re-check and ask rules (and the same budget, deadline and lease renew) as the sweep.
 */
export async function askDeferredSuggestions(args: { nowIso?: string } = {}, deps: ClassifyDeps = {}): Promise<ClassifyResult> {
  const budget = deps.suggestionBudget
  if (!budget || budget.remaining <= 0 || budget.deadlineAt - budget.now() < SUGGESTION_MIN_TIME_LEFT_MS) return emptyResult()
  const nowIso = args.nowIso ?? new Date().toISOString()
  const prepared = await prepareEnv(deps, nowIso)
  if ('blocked' in prepared) return { ...emptyResult(), blocked: prepared.blocked }
  const { env } = prepared
  const rows = await env.loader.deferredTypeSends({ limit: budget.remaining })
  return classifyBatch({ env, rows, nowIso, source: 'sweep' })
}

export type ChainsResult = { groups: number; rowsChanged: number; errors: number }

/** Recompute dirty repeat chains (oldest marker first) and apply the decisions; each marker is cleared at its generation. */
export async function processDirtyChains(args: { limit: number }, deps: ClassifyDeps = {}): Promise<ChainsResult> {
  const loader = deps.loader ?? createLoader(deps.client)
  const client = deps.client ?? createAdminClient()
  const result: ChainsResult = { groups: 0, rowsChanged: 0, errors: 0 }

  const dirty = await loader.dirtyGroups({ limit: args.limit })
  for (const { group, generation } of dirty) {
    result.groups++
    try {
      const members = await loader.chainMembers(group)
      const { decisions } = buildChainDecisions(members)
      const res = await callRpc(client, 'mcdo_apply_chain_decisions', {
        p_group: group,
        p_generation: generation,
        p_decisions: decisions,
      })
      if (!res.ok) result.errors++
      else result.rowsChanged += typeof res.data === 'number' ? res.data : 0
    } catch (error) {
      console.error('[mcdo-form] chain recompute failed', { error })
      result.errors++
    }
  }
  return result
}
