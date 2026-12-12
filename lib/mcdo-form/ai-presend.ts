// AI tidy-up before sending (plan Task 8, spec D11 / D15 / D17 / D18). Rows that reached `awaiting_ai` get the grammar review;
// fixes without drift flags are applied through the system apply RPC (which also moves the row to `queued` in the same
// transaction), a row with nothing to apply goes to `queued` with `ai_tidy = 'no_fixes'`.
//
// Failure ladder:
//  - SYSTEMIC (provider error after the SDK's bounded retries, a full-length timeout, budget paused / no key slot with room,
//    missing key, grammar switch off, a privilege error): D15. `ai_paused_at` + reason, ONE `ai_unavailable` notice per pause,
//    stop. Nothing auto-resumes and nothing is sent untidied.
//  - ROW-SPECIFIC (the model refused or returned unusable output on the primary and the fallback): `ai_failures + 1`; at 2 the
//    row is held `ai_failed` (an admin may send it without tidy-up, audited) and the run continues. No pause.
//  - A TIMEOUT (the call got a real budget, at least TIMEOUT_COUNTS_MS, and did not answer): the production callers give 15-38 s
//    (cron deadline 50 s, approval kick 45 s), never the full 60 s, so it counts against the row like a refusal (two hold it
//    `ai_failed` and the queue moves on) AND against a run streak: TIMEOUT_PAUSE_STREAK timed-out calls in a row (no reply
//    in between) pause with 'timeout' + one notice. Without this a hung provider retried the same oldest row every minute.
//  - No time left (a budget below TIMEOUT_COUNTS_MS) is neither: stop, no pause.
// Logs: constant messages + allowlisted ids only (h14), never UIR text.
import 'server-only'

import { createHash } from 'node:crypto'
import { addDaysPHT, phtDateOf } from '@/lib/datetime/pht'
import { detectFactDrift } from '@/lib/ai-grammar/fact-drift'
import { apiKeyEnvFor } from '@/lib/ai-grammar/keys'
import { aiSlotAvailable } from '@/lib/ai-grammar/key-pool'
import { matchNewlines } from '@/lib/ai-grammar/newlines'
import {
  classifyForReport,
  loadFacts,
  readCurrentNarrativeAs,
  runModelAs,
  type RunOutcome,
} from '@/lib/ai-grammar/review'
import { getGrammarModes } from '@/lib/ai-grammar/settings'
import { createAdminClient } from '@/lib/supabase/admin'
import { raiseMcdoNotice, type McdoNotice } from './events'
import { backlogAllowance } from './pace'
import type { Lane, SendRow, SendState } from './types'

/** A fresh AI call needs at least this long before the run deadline. */
export const MIN_MS_PER_CALL = 25_000
/** Reserve kept back from the deadline for the writes after the call. */
const DEADLINE_RESERVE_MS = 10_000
/** The longest one call may take (D15: reaching it is a systemic timeout). */
export const FULL_TIMEOUT_MS = 60_000
/** A call that timed out with at least this budget counts against its row (callers never give the full 60 s). */
export const TIMEOUT_COUNTS_MS = MIN_MS_PER_CALL - DEADLINE_RESERVE_MS
/** Timed-out calls in a row (no reply between them) that pause the tidy-up with 'timeout'. */
export const TIMEOUT_PAUSE_STREAK = 3
/** SDK retries for a provider error before it counts as an outage (the overall wall budget still bounds the call). */
const SDK_RETRIES = 2
/** Two refusals / unusable replies on one row hold it. */
export const MAX_ROW_FAILURES = 2

const KEY_TIMEOUT_STREAK = 'mcdo_form.ai_timeout_streak'

export type AiPauseReason = 'provider_error' | 'timeout' | 'budget_paused' | 'no_key_slot' | 'missing_key' | 'grammar_off' | 'permission'

const PAUSE_TEXT: Record<AiPauseReason, string> = {
  provider_error: 'the AI service returned errors',
  timeout: 'the AI service did not answer in time',
  budget_paused: 'the AI budget is used up',
  no_key_slot: 'no AI account has room left',
  missing_key: 'no AI key is set up',
  grammar_off: 'the AI grammar check is switched off',
  permission: 'the AI tidy-up was refused by the database',
}

export type PresendSettings = {
  newEnabled: boolean
  backlogEnabled: boolean
  aiPausedAt: string | null
  newEnabledBy: string | null
  backlogEnabledBy: string | null
  ramp: { day1: number; days2to4: number; after: number }
}

export type TransitionResult = 'ok' | 'stale' | 'error'
export type ApplyResult = 'applied' | 'stale' | 'invalid' | 'privilege' | 'error'

/** Everything that touches the send tables; the default implementation is service-role Supabase. Tests pass a fake. */
export interface PresendStore {
  settings(): Promise<PresendSettings | null>
  awaiting(args: { lane: Lane; limit: number; uirIds?: string[] }): Promise<SendRow[]>
  queuedBacklog(): Promise<number>
  /** Distinct PHT days with a backlog send, oldest first, enough to place the ramp (stops after 5). */
  backlogSendDays(): Promise<string[]>
  renewLease(owner: string): Promise<boolean>
  transition(args: { row: SendRow; to: SendState; patch: Record<string, unknown>; reason: string }): Promise<TransitionResult>
  applySystem(args: {
    reportId: string
    opId: string
    actor: string
    expectedRev: number
    items: { check_id: string; final_text: string }[]
    fingerprint: string
  }): Promise<ApplyResult>
  /** Sets `ai_paused_at` only when not already paused; true = this call paused it. */
  pause(reason: AiPauseReason, nowIso: string): Promise<boolean>
  /** Timed-out calls since the last reply (kept across runs). */
  timeoutStreak(): Promise<number>
  setTimeoutStreak(n: number): Promise<void>
  bumpChain(group: string): Promise<void>
}

export type PresendDeps = {
  store?: PresendStore
  /** Service-role client for the narrative read. */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  client?: any
  now?: () => number
  notify?: (notice: McdoNotice) => Promise<boolean>
}

export type PresendReport = {
  /** Rows looked at. */
  considered: number
  /** Model calls made. */
  calls: number
  applied: number
  noFixes: number
  /** Dropped as stale (the row or the text moved on) — picked up again if still waiting. */
  stale: number
  /** Skipped: a field is still being checked (in flight) or no actor to bill. */
  waiting: number
  /** First refusal / unusable reply on a row (retried next run). */
  rowFailures: number
  /** Rows held `ai_failed`. */
  heldFailed: number
  errors: number
  paused: AiPauseReason | null
  stoppedBy: null | 'ai_paused' | 'no_settings' | 'max_calls' | 'deadline' | 'lease_lost' | 'paused' | 'error'
}

const emptyReport = (): PresendReport => ({
  considered: 0, calls: 0, applied: 0, noFixes: 0, stale: 0, waiting: 0, rowFailures: 0, heldFailed: 0, errors: 0, paused: null, stoppedBy: null,
})

// ---------------------------------------------------------------------------------------------------------------------
// Default store
// ---------------------------------------------------------------------------------------------------------------------

function failed(what: string, error: unknown): never {
  throw Object.assign(new Error(`mcdo-form ai-presend read failed: ${what}`), { code: (error as { code?: string } | null)?.code })
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function createPresendStore(client: any = createAdminClient()): PresendStore {
  return {
    async settings() {
      const { data, error } = await client
        .from('mcdo_form_settings')
        .select('new_enabled, backlog_enabled, ai_paused_at, new_enabled_by, backlog_enabled_by, ramp_day1, ramp_days2to4, ramp_after')
        .maybeSingle()
      if (error) failed('settings', error)
      if (!data) return null
      return {
        newEnabled: data.new_enabled === true,
        backlogEnabled: data.backlog_enabled === true,
        aiPausedAt: data.ai_paused_at ?? null,
        newEnabledBy: data.new_enabled_by ?? null,
        backlogEnabledBy: data.backlog_enabled_by ?? null,
        ramp: { day1: Number(data.ramp_day1), days2to4: Number(data.ramp_days2to4), after: Number(data.ramp_after) },
      }
    },

    async awaiting({ lane, limit, uirIds }) {
      const cap = Math.max(1, Math.min(1000, Math.floor(limit)))
      let q = client.from('uir_mcdo_sends').select('*').eq('state', 'awaiting_ai').eq('lane', lane).not('ai_op_id', 'is', null)
      if (uirIds) q = q.in('uir_id', uirIds.slice(0, 50))
      // Oldest incident day first (D3), then filed time, then id; the new lane has the same order and is rarely deep.
      const { data, error } = await q
        .order('incident_day', { ascending: true })
        .order('filed_at', { ascending: true })
        .order('uir_id', { ascending: true })
        .limit(cap)
      if (error) failed('awaiting rows', error)
      return (data ?? []) as SendRow[]
    },

    async queuedBacklog() {
      const { count, error } = await client
        .from('uir_mcdo_sends')
        .select('uir_id', { count: 'exact', head: true })
        .eq('state', 'queued')
        .eq('lane', 'backlog')
      if (error) failed('queued backlog', error)
      return Number(count ?? 0)
    },

    async backlogSendDays() {
      const days = new Set<string>()
      for (let page = 0; page < 20 && days.size < 5; page++) {
        const { data, error } = await client
          .from('uir_mcdo_sends')
          .select('sent_at, uir_id')
          .eq('lane', 'backlog')
          .not('sent_at', 'is', null)
          .order('sent_at', { ascending: true })
          .order('uir_id', { ascending: true })
          .range(page * 1000, page * 1000 + 999)
        if (error) failed('backlog send days', error)
        const rows = (data ?? []) as Array<{ sent_at: string }>
        for (const r of rows) days.add(phtDateOf(r.sent_at))
        if (rows.length < 1000) break
      }
      return [...days].sort()
    },

    async renewLease(owner) {
      const { data, error } = await client.rpc('mcdo_send_lease_renew', { p_owner: owner, p_seconds: 120 })
      if (error) {
        console.error('[mcdo-form] lease renew failed', { code: (error as { code?: string }).code })
        return false
      }
      return data === true
    },

    async transition({ row, to, patch, reason }) {
      const { data, error } = await client.rpc('mcdo_transition', {
        p_uir: row.uir_id,
        p_expected_state: [row.state],
        p_expected_input_rev: row.input_rev,
        p_to: to,
        p_patch: patch,
        p_actor: null,
        p_source: 'ai',
        p_reason: reason,
      })
      if (error) {
        console.error('[mcdo-form] ai transition failed', { uirId: row.uir_id, code: (error as { code?: string }).code })
        return 'error'
      }
      return data === true ? 'ok' : 'stale'
    },

    async applySystem(a) {
      const { data, error } = await client.rpc('ai_grammar_apply_system', {
        p_report_id: a.reportId,
        p_op_id: a.opId,
        p_actor: a.actor,
        p_expected_rev: a.expectedRev,
        p_items: a.items,
        p_fingerprint: a.fingerprint,
      })
      if (error) {
        const code = (error as { code?: string }).code
        console.error('[mcdo-form] ai apply failed', { uirId: a.reportId, code })
        if (code === '55000') return 'stale' // the queued transition failed and rolled back
        if (code === '22023') return 'invalid' // null actor / bad items: a bug, counted against the row
        if (code === '42501') return 'privilege'
        return 'error'
      }
      return Array.isArray(data) && data.length > 0 ? 'applied' : 'stale'
    },

    async pause(reason, nowIso) {
      const { data, error } = await client
        .from('mcdo_form_settings')
        .update({ ai_paused_at: nowIso, ai_paused_reason: reason })
        .eq('id', true)
        .is('ai_paused_at', null)
        .select('id')
      if (error) failed('pause write', error)
      return Array.isArray(data) && data.length > 0
    },

    async timeoutStreak() {
      const { data, error } = await client.from('app_settings').select('value').eq('key', KEY_TIMEOUT_STREAK).maybeSingle()
      if (error) failed('timeout streak', error)
      const n = Number(data?.value)
      return Number.isInteger(n) && n > 0 ? n : 0
    },

    async setTimeoutStreak(n) {
      const { error } = await client.from('app_settings').upsert({ key: KEY_TIMEOUT_STREAK, value: String(n), updated_at: new Date().toISOString() }, { onConflict: 'key' })
      if (error) failed('timeout streak write', error)
    },

    async bumpChain(group) {
      const { error } = await client.rpc('mcdo_bump_chain_dirty', { p_group: group })
      if (error) console.error('[mcdo-form] chain bump failed', { code: (error as { code?: string }).code })
    },
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------------------------------------------------

/** The apply op fingerprint: the same shape the panel's apply action hashes, so a retry with the same op id is a no-op. */
export function applyFingerprint(reportId: string, actor: string, rev: number, items: { check_id: string; final_text: string }[]): string {
  const sorted = [...items].sort((a, b) => a.check_id.localeCompare(b.check_id)).map((i) => [i.check_id, i.final_text])
  return createHash('sha256').update(JSON.stringify({ kind: 'uir', id: reportId, actor, rev, items: sorted }), 'utf8').digest('hex')
}

/** A model failure that belongs to THIS row's text (refusal, truncated or unusable output), not to the service. */
export function isRowSpecificFailure(failure: { outcome: string; errorCode: string } | undefined): boolean {
  if (!failure) return false
  return (
    failure.outcome === 'refused' ||
    failure.outcome === 'truncated' ||
    failure.errorCode === 'invalid_json' ||
    failure.errorCode.startsWith('invalid_output')
  )
}

/** Rows of the backlog worth tidying now: the next send day's allowance minus what is already tidied and waiting. */
export function backlogToPrepare(args: {
  nowIso: string
  ramp: PresendSettings['ramp']
  sendDaysPht: string[]
  queued: number
}): number {
  const tomorrow = addDaysPHT(phtDateOf(args.nowIso), 1)
  const quota = backlogAllowance({
    nowIso: new Date(`${tomorrow}T12:00:00+08:00`).toISOString(),
    s: {
      backlogEnabled: true,
      backlogPaused: false,
      aiPaused: false,
      sendPaused: false,
      continueAt: 'continued',
      ramp: args.ramp,
      windowStart: '00:00',
      windowEnd: '23:59',
    },
    sendDaysPht: args.sendDaysPht,
    sentTodayBacklog: 0,
  }).allowed
  return Math.max(0, quota - args.queued)
}

// ---------------------------------------------------------------------------------------------------------------------
// The run
// ---------------------------------------------------------------------------------------------------------------------

type RowResult =
  | { kind: 'applied' | 'noFixes' | 'stale' | 'waiting' | 'rowFailure' | 'heldFailed' | 'error' }
  | { kind: 'stop'; by: 'deadline' | 'paused'; pause?: AiPauseReason }

/**
 * Tidy `awaiting_ai` rows: new lane first, then the backlog (oldest incident day first, only while its switch is on and only
 * as many as the next send day needs). `deadline` is an epoch-ms instant; `leaseOwner` is the sender's lease (renewed before
 * every row, stop when lost) and may be omitted by a prep-only caller that holds no lease.
 */
export async function runAiPresend(
  args: { uirIds?: string[]; maxCalls: number; deadline: number; leaseOwner?: string },
  deps: PresendDeps = {},
): Promise<PresendReport> {
  const report = emptyReport()
  const store = deps.store ?? createPresendStore()
  const client = deps.client ?? createAdminClient()
  const now = deps.now ?? Date.now
  const notify = deps.notify ?? raiseMcdoNotice

  const settings = await store.settings()
  if (!settings) {
    report.stoppedBy = 'no_settings'
    return report
  }
  if (settings.aiPausedAt) {
    report.stoppedBy = 'ai_paused'
    return report
  }

  // Candidates: the new lane, then the backlog. A lane whose switch is off is not touched (its UIR text would change before
  // the admin has switched sending on).
  const rows: SendRow[] = []
  const maxCalls = Math.max(0, Math.floor(args.maxCalls))
  if (maxCalls === 0) {
    report.stoppedBy = 'max_calls'
    return report
  }
  if (settings.newEnabled) rows.push(...(await store.awaiting({ lane: 'new', limit: maxCalls, uirIds: args.uirIds })))
  if (settings.backlogEnabled && rows.length < maxCalls) {
    const room = maxCalls - rows.length
    let want = room
    if (!args.uirIds) {
      const [sendDays, queued] = await Promise.all([store.backlogSendDays(), store.queuedBacklog()])
      want = Math.min(room, backlogToPrepare({ nowIso: new Date(now()).toISOString(), ramp: settings.ramp, sendDaysPht: sendDays, queued }))
    }
    if (want > 0) rows.push(...(await store.awaiting({ lane: 'backlog', limit: want, uirIds: args.uirIds })))
  }
  if (rows.length === 0) return report

  const systemic = async (reason: AiPauseReason): Promise<void> => {
    report.paused = reason
    report.stoppedBy = 'paused'
    const newly = await store.pause(reason, new Date(now()).toISOString())
    if (newly) {
      await notify({
        kind: 'ai_unavailable',
        title: 'McDo sending paused: AI tidy-up unavailable',
        body: `Sending to McDo is paused because ${PAUSE_TEXT[reason]}. Nothing is sent untidied. Check the AI settings, then resume on the McDo UIR Stats page.`,
        payload: { reason },
      })
    }
  }

  // Preconditions of any AI call (D15). Checked once there is something waiting, so an idle system never pauses.
  const modes = await getGrammarModes()
  const blocked: AiPauseReason | null =
    modes.uir_review === 'off' ? 'grammar_off'
    : !process.env[apiKeyEnvFor('uir')]?.trim() ? 'missing_key'
    : !(await aiSlotAvailable()) ? 'no_key_slot'
    : null
  if (blocked) {
    await systemic(blocked)
    return report
  }

  const streak = { n: await store.timeoutStreak() }
  for (const row of rows) {
    if (report.calls >= maxCalls) {
      report.stoppedBy = 'max_calls'
      break
    }
    if (args.deadline - now() < MIN_MS_PER_CALL) {
      report.stoppedBy = 'deadline'
      break
    }
    if (args.leaseOwner && !(await store.renewLease(args.leaseOwner))) {
      report.stoppedBy = 'lease_lost'
      break
    }
    report.considered++
    let result: RowResult
    try {
      result = await processRow({ row, settings, store, client, deadline: args.deadline, now, report, streak })
    } catch (error) {
      console.error('[mcdo-form] ai presend row failed', { uirId: row.uir_id, error })
      result = { kind: 'error' }
    }
    if (result.kind === 'stop') {
      if (result.pause) await systemic(result.pause)
      else report.stoppedBy = result.by
      break
    }
    if (result.kind === 'error') {
      report.errors++
      report.stoppedBy = 'error'
      break
    }
    const counter = { applied: 'applied', noFixes: 'noFixes', stale: 'stale', waiting: 'waiting', rowFailure: 'rowFailures', heldFailed: 'heldFailed' } as const
    report[counter[result.kind]]++
  }
  return report
}

async function processRow(a: {
  row: SendRow
  settings: PresendSettings
  store: PresendStore
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  client: any
  deadline: number
  now: () => number
  report: PresendReport
  streak: { n: number }
}): Promise<RowResult> {
  const { row, settings, store, client, deadline, now, report, streak } = a
  const setStreak = async (n: number) => {
    if (streak.n === n) return
    streak.n = n
    await store.setTimeoutStreak(n)
  }
  const actor = row.approved_by ?? (row.lane === 'new' ? settings.newEnabledBy : settings.backlogEnabledBy)
  if (!actor || !row.ai_op_id) return { kind: 'waiting' }

  const narrative = await readCurrentNarrativeAs(client, 'uir', row.uir_id)
  if (!narrative) return { kind: 'stale' }

  let states = classifyForReport('uir', narrative.current, await loadFacts('uir', row.uir_id, narrative.current))
  const needs = states.filter((s): s is Extract<typeof s, { state: 'needs_check' }> => s.state === 'needs_check')

  if (needs.length > 0) {
    const budget = Math.min(FULL_TIMEOUT_MS, deadline - now() - DEADLINE_RESERVE_MS)
    const full = budget >= FULL_TIMEOUT_MS
    report.calls++
    const out: RunOutcome = await runModelAs(
      { kind: 'uir', id: row.uir_id, userId: actor, eligible: true },
      Object.fromEntries(needs.map((s) => [s.field, s.text])),
      { timeoutMs: budget, maxRetries: SDK_RETRIES },
    )
    if ('paused' in out) return { kind: 'stop', by: 'paused', pause: 'budget_paused' }
    if ('inFlight' in out) return { kind: 'waiting' }
    const timedOut = !('alreadyChecked' in out) && 'ok' in out && !out.ok && out.failure?.errorCode === 'timeout'
    if (timedOut) {
      if (!full && budget < TIMEOUT_COUNTS_MS) return { kind: 'stop', by: 'deadline' } // too little time was left to blame the service
      const n = streak.n + 1
      if (full || n >= TIMEOUT_PAUSE_STREAK) {
        await setStreak(0) // the admin's resume starts a fresh count
        return { kind: 'stop', by: 'paused', pause: 'timeout' }
      }
      await setStreak(n)
      return rowFailure(row, store, now)
    }
    await setStreak(0) // any answer (even a refusal) shows the service is replying
    if (!('alreadyChecked' in out) && 'ok' in out && !out.ok) {
      if (isRowSpecificFailure(out.failure)) return rowFailure(row, store, now)
      return { kind: 'stop', by: 'paused', pause: 'provider_error' }
    }
    // ok, or another request published the checks meanwhile: read them back.
    states = classifyForReport('uir', narrative.current, await loadFacts('uir', row.uir_id, narrative.current))
  }

  // AI-complete = every field has a final state. A field still being checked elsewhere: not queued, not paused.
  if (states.some((s) => s.state === 'needs_check')) return { kind: 'waiting' }

  const items: { check_id: string; final_text: string }[] = []
  for (const s of states) {
    if (s.state !== 'pending' || s.writerKept) continue
    if (detectFactDrift(s.check.original_text, s.check.suggested_text).flags.length > 0) continue
    items.push({ check_id: s.check.id, final_text: matchNewlines(s.check.suggested_text, s.check.original_text) })
  }

  if (items.length === 0) {
    const t = await store.transition({
      row,
      to: 'queued',
      patch: { ai_tidy: 'no_fixes', prepared_input_rev: row.input_rev },
      reason: 'ai_presend_no_fixes',
    })
    return t === 'ok' ? { kind: 'noFixes' } : t === 'stale' ? { kind: 'stale' } : { kind: 'error' }
  }

  const applied = await store.applySystem({
    reportId: row.uir_id,
    opId: row.ai_op_id,
    actor,
    expectedRev: narrative.rev,
    items,
    fingerprint: applyFingerprint(row.uir_id, actor, narrative.rev, items),
  })
  if (applied === 'applied') return { kind: 'applied' }
  if (applied === 'stale') return { kind: 'stale' }
  if (applied === 'invalid') return rowFailure(row, store, now)
  if (applied === 'privilege') return { kind: 'stop', by: 'paused', pause: 'permission' }
  return { kind: 'error' }
}

/** One refusal / unusable reply: count it; the second holds the row and the run goes on. */
async function rowFailure(row: SendRow, store: PresendStore, now: () => number): Promise<RowResult> {
  const failures = row.ai_failures + 1
  if (failures < MAX_ROW_FAILURES) {
    const t = await store.transition({ row, to: 'awaiting_ai', patch: { ai_failures: failures }, reason: 'ai_presend_failed' })
    return t === 'ok' ? { kind: 'rowFailure' } : t === 'stale' ? { kind: 'stale' } : { kind: 'error' }
  }
  const t = await store.transition({
    row,
    to: 'held',
    patch: { ai_failures: failures, hold_reasons: ['ai_failed'], held_checked_at: new Date(now()).toISOString() },
    reason: 'ai_presend_failed',
  })
  if (t !== 'ok') return t === 'stale' ? { kind: 'stale' } : { kind: 'error' }
  // A row entering `held` changes who can be the chain's sender: recompute the chain.
  if (row.chain_group) await store.bumpChain(row.chain_group)
  return { kind: 'heldFailed' }
}
