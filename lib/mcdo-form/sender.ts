// The McDo sender (plan Task 9; spec D1-D20): one run of the every-minute cron. Under one lease it recovers crashed
// work, runs the classifier / hold sweep / daily reconcile / AI pre-send, then POSTs queued UIRs into McDo's Microsoft
// Form one at a time (new lane first, then the backlog), recording an immutable attempt BEFORE every POST.
//
// Safety model (plan "State rules", "Review Focus" 1-3):
//   - exactly one POST per UIR: `mcdo_send_begin_attempt` re-checks everything under locks and refuses on any change;
//   - a request that may have left (`uncertain`) is never re-sent; two in a row pause sending;
//   - every Microsoft reply that is not a clean 2xx-with-id ends the run; 4xx validation pauses sending;
//   - the lease (120 s) is renewed before every POST; a lost lease stops before the next write.
// Logs: constant messages + allowlisted ids/enums only (h14); never answers, names or reply bodies.
import 'server-only'

import { randomUUID } from 'node:crypto'
import { addDaysPHT, phtDateOf, phtDayBoundsUtc } from '@/lib/datetime/pht'
import { createAdminClient } from '@/lib/supabase/admin'
import { askDeferredSuggestions, classifyReceived, buildChainDecisions, processDirtyChains, storeHash, sweepHeld, type ClassifyDeps, type SuggestionBudget } from './classify'
import { definitionFingerprint, resolveQuestions, type ResolvedQuestions } from './definition'
import { raiseMcdoNotice, runDailyReconcile, type DailyReconcileResult, type McdoNotice, type McdoNoticeKind, type ReconcileDeps } from './events'
import { runAiPresend, type PresendReport } from './ai-presend'
import { aiSuggestionsAvailable, requestMcdoTypeSuggestion } from './ai-type-suggest'
import { fetchFormDefinition, submitResponse, type SubmitOutcome } from './forms-client'
import { incidentPht } from './incident-time'
import { LeaseLostError } from './lease-lost'
import { createLoader, type McdoClient, type McdoLoader } from './load'
import { resolveMcdoType, type MappingRow } from './mapping'
import { backlogAllowance, backlogDayNumber, newLaneAllowance, perRunQuota, STALLED_NEW_MS, stalledLanes, type BacklogBlock, type PaceSettings } from './pace'
import { buildAnswers } from './payload'
import { recordSuggestionBackstop, suggestionsOpen as suggestionsPreflight } from './suggestion-gate'
import { mcdoTargetConfig } from './targets'
import { sweepImportNotices } from '@/lib/mcdo-stores/import/notice-outbox'
import type { FormDefinition, FormTargetConfig, HoldReason, Lane, SendRow } from './types'
import { isStaging } from '@/lib/staging/flag'

// ---------------------------------------------------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------------------------------------------------

export const LEASE_SECONDS = 120
/** Recovery treats an unresolved claim / attempt as dead after two leases. */
export const RECOVER_STALE_SECONDS = 2 * LEASE_SECONDS
export const DEFAULT_DEADLINE_MS = 50_000
/** No new POST when less than this is left of the run (a POST can take up to its 20 s timeout). */
export const MIN_TIME_LEFT_MS = 15_000
export const MIN_GAP_MS = 3_000
/** 2, 4, 8 ... minutes, capped at an hour. */
export const backoffMsForStreak = (streak: number): number => Math.min(2 ** streak, 60) * 60_000
/** Consecutive `uncertain` replies that pause sending. */
export const UNCERTAIN_PAUSE_AT = 2
/** `send_failing` notice when this many consecutive attempts fail. */
export const FAILING_AT = 3
/** One run never posts more than this many backlog rows (the pace quota is usually 1). */
export const BACKLOG_MAX_PER_RUN = 20
const MAX_CONSECUTIVE_DROPS = 5
const FINISH_RETRIES = 3
const AI_MAX_CALLS = 40
/** Type-suggestion model calls one run may make (classify + sweep together); the rest of the held rows wait for the admin. */
export const SUGGESTIONS_PER_RUN = 5
/** The held sweep runs when the UTC minute is a multiple of this. */
export const SWEEP_EVERY_MINUTES = 10
const STALLED_NOTICE_EVERY_MS = 6 * 3_600_000
const RECONCILE_FROM_PHT_HOUR = 6
const DEFINITION_RETRY_MS = 2 * 60_000
/** A bad definition read only pauses sending on the 3rd in a row, the first of the streak at most 30 minutes old (#2649). */
export const DEFINITION_SUSPECT_PAUSE_AT = 3
export const DEFINITION_SUSPECT_WINDOW_MS = 30 * 60_000

const KEY_SEND_DAYS = 'mcdo_form.backlog_send_days'
const KEY_RECONCILE_DAY = 'mcdo_form.reconcile_day'
/** ISO time the last daily reconcile looked up to; the next one looks back from here (events.ts runDailyReconcile). */
const KEY_RECONCILE_THROUGH = 'mcdo_form.reconcile_through'
const KEY_CANARY_DAY = 'mcdo_form.canary_notice_day'
const KEY_STALLED_AT = 'mcdo_form.stalled_notice_at'
/** JSON {first_at, count, reason, fingerprint}: the current streak of bad form-definition reads; '' when there is none. */
const KEY_DEFINITION_SUSPECT = 'mcdo_form.definition_suspect'

/** Which check a bad definition read failed (also the pause notice's reason). */
type DefinitionSuspectReason =
  | 'unparseable'
  | 'not_found'
  | 'closed'
  | 'not_accepting'
  | 'questions_unresolved'
  | 'fingerprint_mismatch'
  | 'no_approved_hash'
type PauseDetail = {
  reason: DefinitionSuspectReason | 'submit_form_closed'
  fingerprint?: string | null
  approvedHash?: string | null
  reads?: number
}

// ---------------------------------------------------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------------------------------------------------

export type SenderReason = 'lease_busy' | 'lease_lost' | 'paused' | 'form_changed' | 'backoff' | 'deadline' | 'not_production'

/** What is stored in `mcdo_form_settings.send_paused_reason`. */
export type SendPauseReason = 'form_changed' | 'rejected_by_form' | 'uncertain_streak' | 'new_cap_reached'

export type SenderReport = {
  reason?: SenderReason
  /** Neither lane could send (switches off / outside the window / waiting for "continue"): nothing was asked of the form. */
  idle?: boolean
  /** The pause this run set (a pause set by someone else is not listed). */
  pausedBy?: SendPauseReason
  backoffUntil?: string
  /** POST requests made. */
  posts: number
  sent: number
  sentNew: number
  sentBacklog: number
  uncertain: number
  rejected: number
  throttled: number
  /** Proven pre-send network failures. */
  networkErrors: number
  /** Rows the payload build held (mcdo_transition to held). */
  held: number
  /** Rows `begin_attempt` refused, or that changed after the claim: put back, nothing posted. */
  dropped: number
  /** Replies we could not record (the attempt stays `dispatching`; the next recovery makes the row `uncertain`, or `sent` when `stashed`). */
  finishFailed: number
  /** Of those, 200 replies whose response id was kept on the attempt (`mcdo_send_stash_response`), so recovery marks the row `sent`. */
  stashed: number
  /** Rows and attempts `mcdo_send_recover` resolved. */
  recovered: number
  noticed: McdoNoticeKind[]
  /** Pre-send steps that threw (the run carried on): chains, classify, sweep, reconcile, ai. */
  stepErrors: string[]
}

export type AiPresendArgs = {
  maxCalls: number
  /** Epoch milliseconds the whole run must end by. */
  deadline: number
  /** The lease owner id, so the step can renew the lease. */
  leaseOwner: string
}

export type SenderDeps = {
  /** Service-role client. Defaults to `createAdminClient()`. */
  client?: McdoClient
  /** Reads. Defaults to the service-role loader over `client`. */
  loader?: McdoLoader
  fetchImpl?: typeof fetch
  /** Epoch ms clock. Defaults to `Date.now`. */
  now?: () => number
  sleep?: (ms: number) => Promise<void>
  newId?: () => string
  /** Defaults to `mcdoTargetConfig` (null unless Production with `MCDO_FORM_URL`). */
  targetConfig?: () => FormTargetConfig | null
  notify?: (notice: McdoNotice) => Promise<boolean>
  processDirtyChains?: (args: { limit: number }, deps?: ClassifyDeps) => Promise<unknown>
  classifyReceived?: (args: { limit: number; nowIso: string }, deps?: ClassifyDeps) => Promise<unknown>
  sweepHeld?: (args: { limit?: number; nowIso?: string }, deps?: ClassifyDeps) => Promise<unknown>
  /** Defaults to `sweepImportNotices` over `client`: delivers the notices committed McDo imports still owe (#3152). Throws one aggregated error when a row failed or is stuck. */
  sweepImportNotices?: (args: { now: () => number; startItemsUntil: number; sendNotAfter: number }) => Promise<unknown>
  askDeferredSuggestions?: (args: { nowIso?: string }, deps?: ClassifyDeps) => Promise<unknown>
  runDailyReconcile?: (args: { nowIso?: string; sinceIso?: string | null }, deps?: ReconcileDeps) => Promise<Partial<Pick<DailyReconcileResult, 'triggerErrors' | 'noticed' | 'windowStartIso' | 'windowEndIso'>> | void>
  /** Defaults to `runAiPresend` of ./ai-presend. */
  runAiPresend?: (args: AiPresendArgs) => Promise<Pick<PresendReport, 'stoppedBy'> | void>
  /** Defaults to `requestMcdoTypeSuggestion`; the classifier calls it for new `held_type` rows. */
  requestTypeSuggestion?: (uirId: string, opts?: { timeoutMs: number; maxRetries: number }) => Promise<void | 'not_attempted'>
  /** Defaults to `aiSuggestionsAvailable`: a read-only "could a suggestion be reserved now" check, made once per run. */
  suggestionsAvailable?: () => Promise<boolean>
}

// ---------------------------------------------------------------------------------------------------------------------
// Rows
// ---------------------------------------------------------------------------------------------------------------------

type Settings = {
  mcdo_client_id: string | null
  new_enabled: boolean
  new_cap_run: number
  new_cap_day: number
  backlog_enabled: boolean
  backlog_continue_at: string | null
  backlog_paused: boolean
  ramp_day1: number
  ramp_days2to4: number
  ramp_after: number
  window_start: string
  window_end: string
  ai_paused_at: string | null
  send_paused_at: string | null
  send_paused_reason: string | null
  consecutive_failures: number
  consecutive_uncertain: number
  consecutive_presend: number
  backoff_until: string | null
  mapping_version: number
}

const emptyReport = (): SenderReport => ({
  posts: 0,
  sent: 0,
  sentNew: 0,
  sentBacklog: 0,
  uncertain: 0,
  rejected: 0,
  throttled: 0,
  networkErrors: 0,
  held: 0,
  dropped: 0,
  finishFailed: 0,
  stashed: 0,
  recovered: 0,
  noticed: [],
  stepErrors: [],
})

const hhmm = (t: string): string => String(t).slice(0, 5)
const isoOf = (ms: number): string => new Date(ms).toISOString()

/** Minutes after PHT midnight (fixed +8 h, no DST). */
function phtMinuteOfDay(iso: string): number {
  const t = (Date.parse(iso) + 8 * 3_600_000) % 86_400_000
  return Math.floor(t / 60_000)
}

function toPace(s: Settings): PaceSettings {
  return {
    backlogEnabled: s.backlog_enabled,
    backlogPaused: s.backlog_paused,
    aiPaused: s.ai_paused_at !== null,
    sendPaused: s.send_paused_at !== null,
    continueAt: s.backlog_continue_at,
    ramp: { day1: s.ramp_day1, days2to4: s.ramp_days2to4, after: s.ramp_after },
    windowStart: hhmm(s.window_start),
    windowEnd: hhmm(s.window_end),
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// The run
// ---------------------------------------------------------------------------------------------------------------------

export async function runSender(args: { nowIso: string; deadlineMs?: number; deps?: SenderDeps }): Promise<SenderReport> {
  // Staging holds a copy of live data (real queued reports): never submit to the form. The same "skipped" answer as a non-production
  // deploy, but given FIRST, before the admin client, any lease or attempt row (and the fetch guard would 451 the form anyway).
  if (isStaging()) return { ...emptyReport(), reason: 'not_production' }
  const deps = args.deps ?? {}
  const client: McdoClient = deps.client ?? createAdminClient()
  const loader = deps.loader ?? createLoader(client)
  const clock = deps.now ?? Date.now
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)))
  const newId = deps.newId ?? randomUUID
  const notify = deps.notify ?? raiseMcdoNotice
  const report = emptyReport()
  const owner = newId()
  const deadlineAt = clock() + (args.deadlineMs ?? DEFAULT_DEADLINE_MS)
  let leaseLost = false

  // ---- small helpers -------------------------------------------------------------------------------------------------

  async function rpc(fn: string, params: Record<string, unknown>): Promise<unknown> {
    const { data, error } = await client.rpc(fn, params)
    if (error) {
      console.error('[mcdo-form] rpc failed', { kind: fn, code: (error as { code?: string }).code })
      throw new Error(`mcdo-form rpc failed: ${fn}`)
    }
    return data
  }

  function failed(what: string, error: unknown): never {
    console.error('[mcdo-form] sender query failed', { kind: what, code: (error as { code?: string } | null)?.code })
    throw new Error(`mcdo-form sender query failed: ${what}`)
  }

  async function renew(): Promise<void> {
    const ok = await rpc('mcdo_send_lease_renew', { p_owner: owner, p_seconds: LEASE_SECONDS })
    if (ok !== true) throw new LeaseLostError()
  }

  async function readSettings(): Promise<Settings> {
    const { data, error } = await client.from('mcdo_form_settings').select('*').maybeSingle()
    if (error) failed('settings', error)
    if (!data) throw new Error('mcdo-form settings row is missing')
    return data as Settings
  }

  /** For a reply already in hand: an unreadable settings row must not stop the reply being recorded. */
  async function readSettingsOrNull(): Promise<Settings | null> {
    try {
      return await readSettings()
    } catch (error) {
      console.error('[mcdo-form] settings unreadable after a reply; recording the reply without them', { error })
      return null
    }
  }

  async function getSetting(key: string): Promise<string | null> {
    const { data, error } = await client.from('app_settings').select('value').eq('key', key).maybeSingle()
    if (error) failed('app_settings read', error)
    return typeof data?.value === 'string' ? data.value : null
  }

  async function setSetting(key: string, value: string): Promise<void> {
    const { error } = await client.from('app_settings').upsert({ key, value, updated_at: isoOf(clock()) }, { onConflict: 'key' })
    if (error) failed('app_settings write', error)
  }

  async function step(name: string, fn: () => Promise<unknown>): Promise<void> {
    try {
      await fn()
    } catch (error) {
      if (error instanceof LeaseLostError) throw error
      console.error('[mcdo-form] sender step failed', { kind: name, error })
      report.stepErrors.push(name)
    } finally {
      await rememberSuggestionsUnavailable()
    }
  }

  /** Backstop: an ask that came back 'not_attempted' (the classifier gave the stamp back) means the read-only check said "open"
   *  while the real reservation refused. Whatever the cause, ask nobody for 30 minutes, so that mismatch costs one stamp pair, not one per run. */
  let retryRecorded = false
  async function rememberSuggestionsUnavailable(): Promise<void> {
    if (!suggestionBudget.unavailable || retryRecorded) return
    retryRecorded = true
    await recordSuggestionBackstop({ set: setSetting }, clock)
  }

  async function raise(notice: McdoNotice): Promise<boolean> {
    const ok = await notify(notice)
    if (ok) report.noticed.push(notice.kind)
    return ok
  }

  /** Pause sending (first writer wins). True when THIS call set the pause. */
  async function pauseSending(reason: SendPauseReason): Promise<boolean> {
    const at = isoOf(clock())
    const { data, error } = await client
      .from('mcdo_form_settings')
      .update({ send_paused_at: at, send_paused_reason: reason, updated_at: at })
      .eq('id', true)
      .is('send_paused_at', null)
      .select('id')
    if (error) failed('pause', error)
    const changed = Array.isArray(data) && data.length > 0
    if (changed) report.pausedBy = reason
    return changed
  }

  /** Never shortens an existing backoff. */
  async function setBackoff(untilMs: number, current: string | null): Promise<string> {
    const currentMs = current ? Date.parse(current) : 0
    const until = isoOf(Math.max(untilMs, currentMs))
    const { error } = await client.from('mcdo_form_settings').update({ backoff_until: until, updated_at: isoOf(clock()) }).eq('id', true)
    if (error) failed('backoff', error)
    report.backoffUntil = until
    return until
  }

  async function invalidateQueued(reason: string): Promise<void> {
    let last = ''
    for (let page = 0; page < 20; page++) {
      let q = client.from('uir_mcdo_sends').select('uir_id').in('state', ['queued', 'awaiting_ai']).order('uir_id', { ascending: true }).limit(500)
      if (last) q = q.gt('uir_id', last)
      const { data, error } = await q
      if (error) failed('invalidate list', error)
      const ids = ((data ?? []) as Array<{ uir_id: string }>).map((r) => r.uir_id)
      if (ids.length === 0) return
      await rpc('invalidate_mcdo_sends', { p_uir_ids: ids, p_detachment_id: null, p_our_type: null, p_reason: reason })
      last = ids[ids.length - 1]!
      if (ids.length < 500) return
    }
  }

  async function pauseForFormChange(detail: PauseDetail): Promise<void> {
    report.reason = 'form_changed'
    const newlyPaused = await pauseSending('form_changed')
    if (!newlyPaused) return
    await step('invalidate', () => invalidateQueued('form_changed'))
    await raise({
      kind: 'form_changed',
      title: 'McDo form changed - sending paused',
      body: 'The McDo form no longer matches the approved copy, or it is closed. Nothing is sent until an admin reviews the form and resumes sending.',
      payload: {
        reason: detail.reason,
        fingerprint: detail.fingerprint ?? null,
        approved_hash: detail.approvedHash ?? null,
        reads: detail.reads ?? 1,
      },
    })
  }

  /**
   * A form-definition read that failed a check. One odd read (a Microsoft hiccup) must not stop all sending: record the streak and
   * back off like an unreachable form; only the 3rd bad read in a row, the streak at most 30 minutes old, pauses (#2649).
   * The streak is cleared when it pauses, so an admin who resumes is not paused again by the very next read.
   */
  async function badDefinitionRead(
    reason: DefinitionSuspectReason,
    fingerprint: string | null,
    approvedHash: string | null,
    currentBackoff: string | null,
  ): Promise<void> {
    const nowMs = clock()
    let prev: { first_at?: unknown; count?: unknown } | null = null
    try {
      prev = JSON.parse((await getSetting(KEY_DEFINITION_SUSPECT)) || 'null')
    } catch {
      prev = null
    }
    const firstMs = typeof prev?.first_at === 'string' ? Date.parse(prev.first_at) : NaN
    const continuing = Number.isFinite(firstMs) && nowMs - firstMs <= DEFINITION_SUSPECT_WINDOW_MS && typeof prev?.count === 'number'
    const count = continuing ? (prev!.count as number) + 1 : 1
    const firstAt = continuing ? (prev!.first_at as string) : isoOf(nowMs)
    if (count >= DEFINITION_SUSPECT_PAUSE_AT) {
      await setSetting(KEY_DEFINITION_SUSPECT, '')
      await pauseForFormChange({ reason, fingerprint, approvedHash, reads: count })
      return
    }
    await setSetting(KEY_DEFINITION_SUSPECT, JSON.stringify({ first_at: firstAt, count, reason, fingerprint }))
    await setBackoff(nowMs + DEFINITION_RETRY_MS, currentBackoff)
    report.reason = 'backoff'
  }

  async function countSent(lane: Lane, today: string): Promise<number> {
    const { gteUtc, lteUtc } = phtDayBoundsUtc(today)
    const { count, error } = await client
      .from('uir_mcdo_sends')
      .select('uir_id', { count: 'exact', head: true })
      .eq('lane', lane)
      .eq('state', 'sent')
      .gte('sent_at', gteUtc)
      .lte('sent_at', lteUtc)
    if (error) failed('sent count', error)
    return Number(count ?? 0)
  }

  /**
   * PHT days before `today` with at least one backlog send (the pace day number). Cached in app_settings as
   * `{ through, days }`: days known for every day before `through`, so a normal run reads nothing new.
   */
  async function backlogSendDays(today: string): Promise<string[]> {
    let cache: { through: string; days: string[] } = { through: '', days: [] }
    try {
      const parsed = JSON.parse((await getSetting(KEY_SEND_DAYS)) ?? 'null') as { through?: unknown; days?: unknown } | null
      if (parsed && typeof parsed.through === 'string' && Array.isArray(parsed.days) && parsed.days.every((d) => typeof d === 'string')) {
        cache = { through: parsed.through, days: parsed.days as string[] }
      }
    } catch {
      /* unreadable cache: rebuild */
    }
    if (cache.through > today) cache = { through: '', days: [] }
    if (cache.through === today) return cache.days

    const before = phtDayBoundsUtc(today).gteUtc
    let from = cache.through ? phtDayBoundsUtc(cache.through).gteUtc : '1970-01-01T00:00:00.000Z'
    const days = [...cache.days]
    let complete = false
    for (let i = 0; i < 400; i++) {
      const { data, error } = await client
        .from('uir_mcdo_sends')
        .select('sent_at')
        .eq('lane', 'backlog')
        .eq('state', 'sent')
        .gte('sent_at', from)
        .lt('sent_at', before)
        .order('sent_at', { ascending: true })
        .limit(1)
      if (error) failed('backlog days', error)
      const at = (data as Array<{ sent_at: string | null }> | null)?.[0]?.sent_at
      if (!at) {
        complete = true
        break
      }
      const day = phtDateOf(at)
      days.push(day)
      from = phtDayBoundsUtc(addDaysPHT(day, 1)).gteUtc
    }
    if (complete) await setSetting(KEY_SEND_DAYS, JSON.stringify({ through: today, days }))
    return days
  }

  async function backlogState(s: Settings, today: string, sentThisRun: number) {
    const sendDaysPht = await backlogSendDays(today)
    const sentTodayBacklog = (await countSent('backlog', today)) + sentThisRun
    const pace = toPace(s)
    const allowance = backlogAllowance({ nowIso: isoOf(clock()), s: pace, sendDaysPht, sentTodayBacklog })
    return { pace, sendDaysPht, sentTodayBacklog, allowance, dayNumber: backlogDayNumber(sendDaysPht, today) }
  }

  async function hasQueued(lane: Lane): Promise<boolean> {
    const { data, error } = await client
      .from('uir_mcdo_sends')
      .select('uir_id')
      .eq('state', 'queued')
      .eq('lane', lane)
      .lte('ready_at', isoOf(clock()))
      .limit(1)
    if (error) failed('queued peek', error)
    return Array.isArray(data) && data.length > 0
  }

  // ---- state changes of one claimed row ------------------------------------------------------------------------------

  const CLEAR_CLAIM = { claim_id: null, claimed_at: null }

  async function transition(row: SendRow, expected: string[], to: string, patch: Record<string, unknown>, reason: string): Promise<boolean> {
    const res = await rpc('mcdo_transition', {
      p_uir: row.uir_id,
      p_expected_state: expected,
      p_expected_input_rev: row.input_rev,
      p_to: to,
      p_patch: patch,
      p_actor: null,
      p_source: 'sender',
      p_reason: reason,
    })
    return res === true
  }

  async function holdRow(row: SendRow, holds: HoldReason[]): Promise<void> {
    const ok = await transition(row, ['sending'], 'held', { hold_reasons: holds, held_checked_at: isoOf(clock()), ...CLEAR_CLAIM }, 'payload_holds')
    report.held++
    // A row entering `held` changes who can be a chain's sender.
    if (ok && row.chain_group) await rpc('mcdo_bump_chain_dirty', { p_group: row.chain_group })
  }

  /** The row changed (or `begin_attempt` refused): put it back; nothing was posted. */
  async function dropRow(row: SendRow): Promise<void> {
    report.dropped++
    const s = await readSettings()
    const laneOff = row.lane === 'new' ? !s.new_enabled : !s.backlog_enabled || s.backlog_paused
    const waiting = laneOff || s.send_paused_at !== null || s.ai_paused_at !== null || (s.backoff_until !== null && Date.parse(s.backoff_until) > clock())
    if (waiting) {
      // A switch, pause or backoff is not a reason to re-classify (and re-run the AI): keep it queued, look again later.
      await transition(row, ['sending'], 'queued', { ...CLEAR_CLAIM, next_attempt_at: isoOf(clock() + 60_000) }, 'sender_waiting')
    } else {
      await transition(row, ['sending'], 'received', { ...CLEAR_CLAIM }, 'changed_before_send')
    }
  }

  async function finishAttempt(
    attemptId: string,
    outcome: 'sent' | 'rejected' | 'throttled' | 'uncertain' | 'network_presend' | 'form_closed',
    httpStatus: number | null,
    responseId: string | null,
    nextAttemptAt: string | null,
  ): Promise<boolean> {
    for (let i = 0; i < FINISH_RETRIES; i++) {
      try {
        const res = await rpc('mcdo_send_finish_attempt', {
          p_attempt: attemptId,
          p_outcome: outcome,
          p_http_status: httpStatus,
          p_response_id: responseId,
          p_next_attempt_at: nextAttemptAt,
        })
        // false = already resolved (recovery abandoned it first): the DB owns the row now; nothing more to write.
        return res === true
      } catch {
        if (i < FINISH_RETRIES - 1) await sleep(500)
      }
    }
    // Could not record the reply. The attempt stays `dispatching`; the next recovery makes the row `uncertain`
    // (never re-sent). Stop writing this run: the database is not answering.
    report.finishFailed++
    // A 200 with a response id is the one reply worth keeping: stash the id on the attempt so the next recovery marks the
    // row `sent` instead of `uncertain`. If the stash fails too, the row stays `uncertain` (never re-sent).
    if (outcome === 'sent' && responseId) {
      for (let i = 0; i < FINISH_RETRIES; i++) {
        try {
          const res = await rpc('mcdo_send_stash_response', { p_attempt: attemptId, p_response_id: responseId, p_http_status: httpStatus })
          if (res === true) report.stashed++
          break
        } catch {
          if (i < FINISH_RETRIES - 1) await sleep(500)
        }
      }
    }
    return false
  }

  // ---- one POST ------------------------------------------------------------------------------------------------------

  type Context = { cfg: FormTargetConfig; def: FormDefinition; q: ResolvedQuestions; mappings: MappingRow[]; fingerprint: string }
  type Step = 'sent' | 'empty' | 'skipped' | 'stop'
  let lastPostAt: number | null = null
  let consecutiveDrops = 0

  async function sendOne(lane: Lane, ctx: Context): Promise<Step> {
    if (lastPostAt !== null) {
      const wait = MIN_GAP_MS - (clock() - lastPostAt)
      if (wait > 0) await sleep(wait)
    }
    await renew()
    if (deadlineAt - clock() < MIN_TIME_LEFT_MS) {
      report.reason ??= 'deadline'
      return 'stop'
    }

    const claimId = newId()
    const claimed = await rpc('mcdo_send_claim', { p_lane: lane, p_owner: owner, p_claim: claimId })
    const row = (Array.isArray(claimed) ? claimed[0] : claimed) as SendRow | null | undefined
    if (!row || !row.uir_id) return 'empty'

    // Re-read everything the payload depends on, now that the row is ours.
    const facts = (await loader.uirFacts([row.uir_id])).get(row.uir_id)
    if (!facts) {
      await dropRow(row)
      return countDrop()
    }
    if (facts.franchise) {
      // The post became franchise after the claim (or an attempt that ended in a retry requeued the row): never dispatch it.
      const ok = await transition(row, ['sending'], 'skipped_franchise', { hold_reasons: [], held_checked_at: null, ...CLEAR_CLAIM }, 'franchise')
      if (ok && row.chain_group) await rpc('mcdo_bump_chain_dirty', { p_group: row.chain_group })
      return 'skipped'
    }
    const type = resolveMcdoType({ ourColour: facts.riskCategory, ourType: facts.incidentType, overrideMcdoType: row.override_mcdo_type }, ctx.mappings, ctx.q)
    if (!type.ok) {
      await holdRow(row, [type.hold])
      return 'skipped'
    }
    const incident = incidentPht(facts.incidentDateIso, facts.whenText, facts.filedAtIso)

    // Chain-open is not stored on the row: recompute it from the chain as it is now.
    let isUpdate = row.is_update
    let chainOpenUntil: string | null = null
    if (row.chain_group) {
      const d = buildChainDecisions(await loader.chainMembers(row.chain_group)).computed.get(row.uir_id)
      if (d?.decision === 'repeat') {
        await dropRow(row) // an earlier sender appeared: the classifier decides
        // the stored decision (computed while a member was held, say) is stale: mark the chain so the classifier recomputes it
        await rpc('mcdo_bump_chain_dirty', { p_group: row.chain_group })
        return countDrop()
      }
      if (d) {
        isUpdate = d.isUpdate
        chainOpenUntil = d.chainOpenUntil
      }
    }

    const built = buildAnswers(
      {
        filedAtIso: facts.filedAtIso,
        incident,
        todayPht: phtDateOf(isoOf(clock())),
        store: facts.store,
        noStoreHold: facts.roving ? 'no_roving_pick' : 'no_store_link',
        mcdoColour: type.mcdoColour,
        mcdoType: type.mcdoType,
        texts: facts.texts,
        guardFullName: facts.guardFullName,
        status:
          row.status_source === 'sa' && row.mcdo_status
            ? { source: 'sa', value: row.mcdo_status }
            : { source: 'rule', ongoing: type.ongoing, caseClosed: type.caseClosed, isUpdate, chainOpenUntil },
      },
      ctx.q,
    )
    if (!built.ok) {
      await holdRow(row, built.holds)
      return 'skipped'
    }

    // The immutable record BEFORE the POST; refused when anything changed since the claim.
    const attemptId = await rpc('mcdo_send_begin_attempt', {
      p_uir: row.uir_id,
      p_owner: owner,
      p_claim: claimId,
      p_input_rev: row.input_rev,
      p_payload: built.snapshot,
      p_payload_hash: built.hash,
      p_definition_hash: ctx.fingerprint,
      p_mapping_version: row.mapping_version,
      p_store_hash: storeHash(facts.store),
    })
    if (typeof attemptId !== 'string' || !attemptId) {
      await dropRow(row)
      return countDrop()
    }
    consecutiveDrops = 0

    const startedAtIso = isoOf(clock())
    report.posts++
    let outcome: SubmitOutcome
    try {
      outcome = await submitResponse(
        ctx.cfg,
        ctx.def,
        built.answers,
        { startedAtIso, submittedAtIso: isoOf(clock()), timeoutMs: Math.max(5_000, Math.min(20_000, deadlineAt - clock() - 2_000)) },
        deps.fetchImpl,
      )
    } catch (error) {
      // Anything unexpected after the attempt was recorded: the request may have left.
      console.error('[mcdo-form] submit failed unexpectedly', { uirId: row.uir_id, error })
      outcome = { kind: 'uncertain', reason: 'reset', httpStatus: null }
    }
    lastPostAt = clock()
    return afterReply(row, attemptId, outcome)
  }

  function countDrop(): Step {
    consecutiveDrops++
    return consecutiveDrops >= MAX_CONSECUTIVE_DROPS ? 'stop' : 'skipped'
  }

  async function afterReply(row: SendRow, attemptId: string, outcome: SubmitOutcome): Promise<Step> {
    const nowMs = clock()

    // The reply is the one thing that cannot be re-fetched: record it BEFORE anything that can fail for an unrelated reason.
    // Only `sent`, `rejected` and `form_closed` need no settings; `uncertain` and the back-off kinds decide their follow-up (pause,
    // notice, back-off) from the COMMITTED counters, read again after finish_attempt (the database already counted this reply in
    // them). The read BEFORE finish_attempt only supplies the row's own retry time and a fallback (its counters + 1) when the read
    // after it fails. A failed read never stops the reply from being recorded, and never skips a pause: an unknown streak pauses.
    if (outcome.kind === 'sent') {
      if (!(await finishAttempt(attemptId, 'sent', 201, outcome.responseId, null))) return 'stop'
      report.sent++
      if (row.lane === 'new') report.sentNew++
      else report.sentBacklog++
      return 'sent'
    }

    if (outcome.kind === 'uncertain') {
      const before = await readSettingsOrNull()
      if (!(await finishAttempt(attemptId, 'uncertain', outcome.httpStatus, null, null))) return 'stop'
      report.uncertain++
      // The committed streak (it already includes this reply); if that read fails, the earlier read + 1. Both unreadable: the
      // streak is unknown, and a pause is safe where skipping it is not (the run gate never looks at the counter, and the next
      // `sent` reply zeroes it).
      const after = await readSettingsOrNull()
      const streak = after ? after.consecutive_uncertain : before ? before.consecutive_uncertain + 1 : null
      const pause = streak === null || streak >= UNCERTAIN_PAUSE_AT
      const unknownCount = ' Sending is paused because the count of unclear answers in a row could not be read; check the form, then resume.'
      await raise({
        kind: 'uncertain',
        title: 'A UIR may or may not have reached the McDo form',
        body:
          'McDo gave no clear answer to a submit. That UIR is held as "uncertain" and will not be sent again by itself; an admin must check the form.' +
          (streak === null ? unknownCount : ''),
        payload: { reason: outcome.reason, http_status: outcome.httpStatus },
      })
      if (pause) {
        // mcdo_send_finish_attempt already paused in the counter's own transaction when the streak reached the threshold (so a failed
        // pause write or notice cannot lose it); this call is the fallback for an unreadable streak, and a no-op otherwise.
        const newly = await pauseSending('uncertain_streak')
        if (!newly && after?.send_paused_reason === 'uncertain_streak') report.pausedBy = 'uncertain_streak'
      }
      report.reason = pause ? 'paused' : report.reason
      return 'stop'
    }

    if (outcome.kind === 'rejected') {
      if (!(await finishAttempt(attemptId, 'rejected', outcome.httpStatus, null, null))) return 'stop'
      report.rejected++
      // A row the form rejected before (and that was resumed) must not block the queue forever.
      if (typeof row.last_error_code === 'string' && row.last_error_code.startsWith('rejected:')) {
        await transition(row, ['queued'], 'failed', {}, 'rejected_again')
      }
      if (await pauseSending('rejected_by_form')) {
        await raise({
          kind: 'send_failing',
          title: 'McDo form rejected a submit - sending paused',
          body: 'The McDo form refused a submit as invalid. Sending is paused until an admin checks the form and resumes.',
          payload: { http_status: outcome.httpStatus },
        })
      }
      report.reason = 'paused'
      return 'stop'
    }

    if (outcome.kind === 'form_closed') {
      // Nothing was stored: the row goes back to the queue and no failure is counted.
      const until = isoOf(nowMs + DEFINITION_RETRY_MS)
      if (!(await finishAttempt(attemptId, 'form_closed', 403, null, until))) return 'stop'
      await pauseForFormChange({ reason: 'submit_form_closed' })
      return 'stop'
    }

    // throttled / network_presend: nothing was stored; back off. Only `throttled` counts as a failure (the database counts it);
    // a proven pre-send network failure is recorded with its own outcome and counts nothing, so it can never raise send_failing.
    // Each kind backs off by its own streak (the database counts it): failures for throttled, the pre-send streak for network errors,
    // so a network that stays down is retried less and less often instead of every 2 minutes forever.
    // The row's own retry time comes from the counters read before the reply was recorded (a first failure when that read fails);
    // the global back-off and the notice come from the COMMITTED counters, read again after finish_attempt, so a failed read
    // cannot shorten the back-off or lose the (equality-checked) notice. Both reads failing: shortest back-off, no notice.
    const throttled = outcome.kind === 'throttled'
    const streakOf = (c: Settings, plus: number) => (throttled ? c.consecutive_failures : c.consecutive_presend) + plus
    const before = await readSettingsOrNull()
    const retryMs = outcome.kind === 'throttled' && outcome.retryAfterSec !== null ? outcome.retryAfterSec * 1000 : 0
    const rowBackoffMs = Math.max(retryMs, backoffMsForStreak(before ? streakOf(before, 1) : 1))
    const httpStatus = outcome.kind === 'throttled' ? outcome.httpStatus : null
    if (!(await finishAttempt(attemptId, throttled ? 'throttled' : 'network_presend', httpStatus, null, isoOf(nowMs + rowBackoffMs)))) return 'stop'
    if (throttled) report.throttled++
    else report.networkErrors++
    const after = await readSettingsOrNull()
    const streak = after ? streakOf(after, 0) : before ? streakOf(before, 1) : null
    const backoffMs = Math.max(retryMs, backoffMsForStreak(streak ?? 1))
    await setBackoff(nowMs + backoffMs, (after ?? before)?.backoff_until ?? null)
    if (throttled && streak === null) {
      console.error('[mcdo-form] failure count unreadable after a throttled reply; the send_failing notice is skipped')
    } else if (throttled && streak === FAILING_AT) {
      await raise({
        kind: 'send_failing',
        title: 'McDo sending keeps failing',
        body: 'Three submits in a row did not go through. Sending backs off automatically; check the McDo form if this continues.',
        payload: { failures: streak },
      })
    }
    report.reason = 'backoff'
    return 'stop'
  }

  // ---- canary and watchdog -------------------------------------------------------------------------------------------

  async function canaryCheck(s: Settings, today: string, sentThisRun: number): Promise<void> {
    if (!s.backlog_enabled || s.backlog_paused || s.send_paused_at || s.ai_paused_at) return
    const b = await backlogState(s, today, sentThisRun)
    const dayOneUsed = b.dayNumber === 1 && (b.allowance.blockedBy as BacklogBlock | null) === 'daily_limit_reached'
    const waiting = b.allowance.blockedBy === 'awaiting_continue'
    if (!dayOneUsed && !waiting) return
    if ((await getSetting(KEY_CANARY_DAY)) === today) return
    const ok = await raise({
      kind: 'canary_ready',
      title: dayOneUsed ? 'McDo backlog: day 1 sent - please check the form' : 'McDo backlog is waiting for "continue"',
      body: dayOneUsed
        ? "Day 1's allowance has been sent. Check the entries in McDo's form, then press continue to carry on."
        : 'The backlog is paused until an admin checks the form and presses continue for today.',
      payload: { day_number: b.dayNumber, sent_today: b.sentTodayBacklog },
    })
    if (ok) await setSetting(KEY_CANARY_DAY, today)
  }

  async function watchdog(s: Settings): Promise<void> {
    if (s.send_paused_at || s.ai_paused_at) return
    const nowMs = clock()
    const nowIso = isoOf(nowMs)
    const oldestSendable = async (lane: Lane): Promise<SendRow | null> => {
      const { data, error } = await client
        .from('uir_mcdo_sends')
        .select('uir_id, ready_at, updated_at, next_attempt_at')
        .eq('state', 'queued')
        .eq('lane', lane)
        .lte('ready_at', nowIso)
        .order('ready_at', { ascending: true })
        .limit(50)
      if (error) failed('watchdog read', error)
      const rows = ((data ?? []) as SendRow[]).filter((r) => !r.next_attempt_at || Date.parse(r.next_attempt_at) <= nowMs)
      return rows[0] ?? null
    }

    // The same pure check the progress banner uses (pace.ts stalledLanes): the new lane by wall clock, the backlog in window time.
    const newRow = s.new_enabled ? await oldestSendable('new') : null
    let backlogRow: SendRow | null = null
    let backlogBlockedBy: BacklogBlock | null = 'switch_off'
    let lastBacklogSentAt: string | null = null
    if (s.backlog_enabled && !s.backlog_paused) {
      const b = await backlogState(s, phtDateOf(nowIso), 0)
      backlogBlockedBy = b.allowance.blockedBy as BacklogBlock | null
      if (backlogBlockedBy === null) {
        backlogRow = await oldestSendable('backlog')
        const { data, error } = await client
          .from('uir_mcdo_sends')
          .select('sent_at')
          .eq('lane', 'backlog')
          .eq('state', 'sent')
          .gte('sent_at', '1970-01-01T00:00:00.000Z')
          .order('sent_at', { ascending: false })
          .limit(1)
        if (error) failed('watchdog last send', error)
        lastBacklogSentAt = (data as Array<{ sent_at: string | null }> | null)?.[0]?.sent_at ?? null
      }
    }
    const lanes = stalledLanes({
      nowMs,
      s: toPace(s),
      newEnabled: s.new_enabled,
      oldestNewReadyAt: newRow?.ready_at ?? null,
      oldestBacklogTouchedAt: backlogRow?.updated_at ?? null,
      lastBacklogSentAt,
      backlogBlockedBy,
    })
    // New-lane rows stuck waiting for the AI tidy-up are not "queued", so the pace check above never sees them (a hung AI call
    // leaves the oldest one retried every run). The same 30 minutes, while the new switch is on. Backlog rows wait in awaiting_ai
    // by design (the tidy-up prepares them at the next send day's pace, ai-presend.ts), so they are not read here; a hung AI
    // on the backlog is covered by the timeout hold and the pause ladder.
    let aiStuck = false
    if (s.new_enabled) {
      const { data: waitingAi, error: waitingAiError } = await client
        .from('uir_mcdo_sends')
        .select('uir_id, lane, ai_op_id, updated_at')
        .eq('state', 'awaiting_ai')
        .eq('lane', 'new')
        .lte('updated_at', isoOf(nowMs - STALLED_NEW_MS))
        .order('updated_at', { ascending: true })
        .limit(50)
      if (waitingAiError) failed('watchdog awaiting_ai read', waitingAiError)
      aiStuck = ((waitingAi ?? []) as SendRow[]).some((r) => !!r.ai_op_id)
    }
    if (lanes.length === 0 && !aiStuck) return
    const last = await getSetting(KEY_STALLED_AT)
    if (last && nowMs - Date.parse(last) < STALLED_NOTICE_EVERY_MS) return
    const ok = await raise({
      kind: 'stalled',
      title: 'McDo sending looks stalled',
      body: `${[
        ...lanes.map((l) => (l === 'new' ? 'New UIRs have been waiting over 30 minutes' : 'The backlog has not moved for a full sending day')),
        ...(aiStuck ? ['UIRs have been waiting over 30 minutes for the AI tidy-up'] : []),
      ].join(' and ')}, and no pause is set. Check the McDo UIR Stats page.`,
      payload: { lanes: lanes.join(','), ai_waiting: aiStuck },
    })
    if (ok) await setSetting(KEY_STALLED_AT, nowIso)
  }

  // ---- the run ---------------------------------------------------------------------------------------------------------

  const suggestionBudget: SuggestionBudget = { remaining: SUGGESTIONS_PER_RUN, deadlineAt, now: clock, renew, skipped: 0 }
  const classifyDeps: ClassifyDeps = {
    client, loader, requestTypeSuggestion: deps.requestTypeSuggestion ?? requestMcdoTypeSuggestion, suggestionBudget,
  }

  /** Read-only and fail-closed: anything but a clear "yes" (paused budget, no key slot, a failed read, or a recent 'not_attempted'
   *  still inside its 30 minutes) means no asks this run. */
  async function suggestionsOpen(): Promise<boolean> {
    return suggestionsPreflight({ get: getSetting }, clock, deps.suggestionsAvailable ?? aiSuggestionsAvailable)
  }

  async function runLocked(): Promise<void> {
    report.recovered = Number(await rpc('mcdo_send_recover', { p_stale_seconds: RECOVER_STALE_SECONDS })) || 0
    await renew()
    // While the AI budget is paused a suggestion cannot run, so ask nobody: no stamp, no transition, no deferred query. Held rows
    // stay never-asked and are picked up once the budget is back (asking anyway would stamp and un-stamp, two audit events, per row per run).
    if (!(await suggestionsOpen())) suggestionBudget.remaining = 0

    await step('chains', () => (deps.processDirtyChains ?? processDirtyChains)({ limit: 50 }, classifyDeps))
    await step('classify', () => (deps.classifyReceived ?? classifyReceived)({ limit: 200, nowIso: args.nowIso }, classifyDeps))
    // Every 10 minutes (UTC :00, :10 ...), not hourly: a mapping or store change re-checks ~3,000 held rows in hours, not a day. The sweep
    // stops itself when the run has little time left (classifyBatch), so it never starves the send step below.
    if (new Date(args.nowIso).getUTCMinutes() % SWEEP_EVERY_MINUTES === 0) {
      await step('sweep', () => (deps.sweepHeld ?? sweepHeld)({ limit: 500, nowIso: args.nowIso }, classifyDeps))
    }
    const todayAtStart = phtDateOf(args.nowIso)
    if (phtMinuteOfDay(args.nowIso) >= RECONCILE_FROM_PHT_HOUR * 60) {
      await step('reconcile', async () => {
        if ((await getSetting(KEY_RECONCILE_DAY)) === todayAtStart) return
        const sinceIso = await getSetting(KEY_RECONCILE_THROUGH)
        const res = await (deps.runDailyReconcile ?? runDailyReconcile)({ nowIso: args.nowIso, sinceIso }, { client, notify })
        // The boundary is the window end the reconcile reported (a margin before now: a late-committing error row stays inside the next
        // window). It stays put when errors were counted but the notice was not delivered, so the next run's window still covers them.
        // When the saved boundary was absent or unusable (first run, unreadable, future) the window used a fixed lookback from this run's
        // clock; a lost notice then saves that window start, or tomorrow's fresh lookback would drop the unreported errors (R2-B1).
        // The boundary first: if the day key write then fails, the rerun's window is only the gap since this run (no repeat notice).
        const noticeLost = Number(res?.triggerErrors ?? 0) > 0 && res?.noticed !== true
        if (res?.windowEndIso && !noticeLost) await setSetting(KEY_RECONCILE_THROUGH, res.windowEndIso)
        else if (noticeLost && res?.windowStartIso && !(sinceIso && Date.parse(sinceIso) === Date.parse(res.windowStartIso))) {
          await setSetting(KEY_RECONCILE_THROUGH, res.windowStartIso)
        }
        await setSetting(KEY_RECONCILE_DAY, todayAtStart)
      })
    }

    let s = await readSettings()
    if (!s.ai_paused_at) {
      await renew()
      let aiStoppedBy: string | null = null
      await step('ai', async () => {
        const res = await (deps.runAiPresend ?? runAiPresend)({ maxCalls: AI_MAX_CALLS, deadline: deadlineAt, leaseOwner: owner })
        aiStoppedBy = res?.stoppedBy ?? null
      })
      // The pre-send saw the lease go: stop before any further write.
      if (aiStoppedBy === 'lease_lost') throw new LeaseLostError()
      s = await readSettings()
    }

    if (s.ai_paused_at || s.send_paused_at) {
      report.reason = 'paused'
      return
    }
    if (s.backoff_until && Date.parse(s.backoff_until) > clock()) {
      report.reason = 'backoff'
      report.backoffUntil = s.backoff_until
      return
    }
    const cfg = (deps.targetConfig ?? mcdoTargetConfig)()
    if (!cfg) {
      report.reason = 'not_production'
      return
    }

    // What may be sent this run, decided before the form is asked anything.
    const today = phtDateOf(isoOf(clock()))
    const newOn = s.new_enabled
    const backlogOn = s.backlog_enabled && !s.backlog_paused
    const planned = backlogOn ? await backlogState(s, today, 0) : null
    if (!newOn && !(planned && planned.allowance.allowed > 0)) {
      report.idle = true
      await canaryCheck(s, today, 0)
      return
    }

    await renew()
    const defRes = await fetchFormDefinition(cfg, deps.fetchImpl)
    if (!defRes.ok) {
      if (defRes.reason === 'http_error') {
        // Microsoft did not answer usefully: end the run, look again shortly. Not a pause.
        await setBackoff(clock() + DEFINITION_RETRY_MS, s.backoff_until)
        report.reason = 'backoff'
        return
      }
      await badDefinitionRead(defRes.reason, null, null, s.backoff_until)
      return
    }
    const def = defRes.def
    const fingerprint = definitionFingerprint(def)
    const { data: target, error: targetError } = await client.from('mcdo_form_targets').select('approved_hash').eq('target', 'mcdo').maybeSingle()
    if (targetError) failed('target', targetError)
    if (!target?.approved_hash) {
      // No approved copy to compare with is our own state, not a form hiccup: pause at once.
      await pauseForFormChange({ reason: 'no_approved_hash', fingerprint })
      return
    }
    const resolved = resolveQuestions(def)
    const failedCheck: DefinitionSuspectReason | null = !def.acceptingResponses
      ? 'not_accepting'
      : !resolved.ok
        ? 'questions_unresolved'
        : fingerprint !== target.approved_hash
          ? 'fingerprint_mismatch'
          : null
    if (failedCheck || !resolved.ok) {
      await badDefinitionRead(failedCheck ?? 'questions_unresolved', fingerprint, target.approved_hash, s.backoff_until)
      return
    }
    if (await getSetting(KEY_DEFINITION_SUSPECT)) await setSetting(KEY_DEFINITION_SUSPECT, '')
    const ctx: Context = { cfg, def, q: resolved.q, mappings: await loader.mappings(), fingerprint }

    // New lane first: any hour, ahead of the backlog, never waits for it.
    if (newOn) {
      const base = await countSent('new', today)
      for (;;) {
        const allow = newLaneAllowance({ sentThisRun: report.sentNew, sentTodayNew: base + report.sentNew, capRun: s.new_cap_run, capDay: s.new_cap_day })
        if (allow.allowed <= 0) {
          // A cap is a safety stop: pause only when more is waiting (a drained queue is a normal end).
          if (await hasQueued('new')) {
            if (await pauseSending('new_cap_reached')) {
              await raise({
                kind: 'new_cap_reached',
                title: 'McDo new-UIR cap reached - sending paused',
                body: `More new UIRs are waiting than the safety cap allows (${allow.capHit === 'day' ? 'per day' : 'per run'}). Check for a loop, then resume.`,
                payload: { cap: allow.capHit },
              })
            }
            report.reason = 'paused'
            return
          }
          break
        }
        const r = await sendOne('new', ctx)
        if (r === 'stop') return afterRun(today)
        if (r === 'empty') break
      }
    }

    // Backlog: oldest incident day first, paced.
    if (backlogOn) {
      s = await readSettings()
      const b = await backlogState(s, today, 0)
      const quota = perRunQuota({
        remainingToday: b.allowance.allowed,
        nowIso: isoOf(clock()),
        windowEnd: b.pace.windowEnd,
        cadenceMinutes: 1,
        maxPerRun: BACKLOG_MAX_PER_RUN,
      })
      while (b.allowance.allowed > 0 && report.sentBacklog < quota) {
        const r = await sendOne('backlog', ctx)
        if (r === 'stop') return afterRun(today)
        if (r === 'empty') break
      }
    }
    await afterRun(today)
  }

  /**
   * Budget left over (the classifier and sweep skip rows once it is spent): ask a few never-asked held_type rows, oldest first.
   * Runs AFTER the send phase (and on every way out of it: paused, idle, backoff, deadline): a slow model call must never leave a
   * run with less than MIN_TIME_LEFT_MS and so nothing sent. It still honours the run deadline and renews the lease before each ask.
   */
  async function runDeferred(): Promise<void> {
    // FIRST, on every tick: the import notices a committed import still owes (a lost Confirm answer or a stopped server). An item starts only while >= 20 s remain to the 60-s limit.
    await step('import-notices', () => (deps.sweepImportNotices ?? ((a) => sweepImportNotices(client as never, a)))({ now: clock, startItemsUntil: deadlineAt - 10_000, sendNotAfter: deadlineAt - 5_000 }))
    await step('deferred', () => (deps.askDeferredSuggestions ?? askDeferredSuggestions)({ nowIso: args.nowIso }, classifyDeps))
  }

  /** Canary and watchdog after a run that sent normally (not after a backoff or a pause). */
  async function afterRun(today: string): Promise<void> {
    if (report.reason && report.reason !== 'deadline') return
    // A run that ended on a bad reply already raised its own notice; the queue waiting is expected.
    if (report.uncertain + report.rejected + report.throttled + report.networkErrors + report.finishFailed > 0) return
    const fresh = await readSettings()
    await step('canary', () => canaryCheck(fresh, today, 0))
    await step('watchdog', () => watchdog(fresh))
  }

  // ---- lease -----------------------------------------------------------------------------------------------------------

  const acquired = await rpc('mcdo_send_lease_acquire', { p_owner: owner, p_seconds: LEASE_SECONDS })
  if (acquired !== true) {
    report.reason = 'lease_busy'
    return report
  }
  try {
    await runLocked()
    await runDeferred()
  } catch (error) {
    if (!(error instanceof LeaseLostError)) throw error
    leaseLost = true
    report.reason = 'lease_lost'
  } finally {
    if (!leaseLost) {
      try {
        await rpc('mcdo_send_lease_release', { p_owner: owner })
      } catch {
        /* the lease expires by itself */
      }
    }
  }
  return report
}
