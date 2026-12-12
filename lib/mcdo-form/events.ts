// Audit events and admin notices for the McDo send engine (plan Task 8; kinds seeded by migration 20261119100000).
// Notices are registry rows (source 'admin', key 'mcdo_form.<kind>'); `notifyAdmins` resolves audience and channels.
// Logs: constant messages + allowlisted ids only (h14); never UIR text, names or reply bodies.
import 'server-only'

import { createAdminClient } from '@/lib/supabase/admin'
import { notifyAdmins } from '@/lib/notifications/admin-notify'
import type { SendEventSource, SendState } from './types'

export type McdoNoticeKind =
  | 'form_changed'
  | 'send_failing'
  | 'ai_unavailable'
  | 'uncertain'
  | 'canary_ready'
  | 'stalled'
  | 'new_cap_reached'
  | 'reconcile_repaired'

type Priority = 'critical' | 'high' | 'medium' | 'low'

/** Priorities mirror the seeded registry severities. */
const NOTICE_PRIORITY: Record<McdoNoticeKind, Priority> = {
  form_changed: 'critical',
  send_failing: 'high',
  ai_unavailable: 'high',
  uncertain: 'medium',
  canary_ready: 'medium',
  stalled: 'high',
  new_cap_reached: 'high',
  reconcile_repaired: 'medium',
}

export type McdoNotice = {
  kind: McdoNoticeKind
  title: string
  body: string
  /** Counts and enums only: never UIR text or names. */
  payload?: Record<string, string | number | boolean | null>
}

/** Raise one admin notice. Returns false (and logs a constant line) when the fan-out failed; never throws. */
export async function raiseMcdoNotice(notice: McdoNotice): Promise<boolean> {
  try {
    await notifyAdmins({
      allFailed: 'queue',
      type: `mcdo_form.${notice.kind}`,
      priority: NOTICE_PRIORITY[notice.kind],
      resourceType: 'mcdo_form_settings',
      title: notice.title,
      body: notice.body,
      payload: notice.payload ?? {},
    })
    return true
  } catch (error) {
    console.error('[mcdo-form] notice failed', { kind: notice.kind, error })
    return false
  }
}

export type SendEventInput = {
  uirId: string
  fromState: SendState | null
  toState: SendState
  source: SendEventSource
  actor?: string | null
  detail?: Record<string, string | number | boolean | null> | null
}

/** Append one `uir_mcdo_send_events` row for a change the RPCs do not already record. Never throws. */
export async function recordSendEvent(event: SendEventInput): Promise<boolean> {
  try {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { error } = await (createAdminClient() as any).from('uir_mcdo_send_events').insert({
      uir_id: event.uirId,
      from_state: event.fromState,
      to_state: event.toState,
      source: event.source,
      actor: event.actor ?? null,
      detail: event.detail ?? null,
    })
    if (error) {
      console.error('[mcdo-form] event insert failed', { uirId: event.uirId, code: error.code })
      return false
    }
    return true
  } catch (error) {
    console.error('[mcdo-form] event insert failed', { uirId: event.uirId, error })
    return false
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// Daily reconcile
// ---------------------------------------------------------------------------------------------------------------------

export type ReconcileSummary = {
  inserted: number
  to_not_eligible: number
  to_received: number
  flagged_locked: number
  client_changed: boolean
  client_unresolved: boolean
  /** UIRs whose failed approval-trigger run was re-classified by this run (#2008). */
  trigger_repaired: number
  /** UIRs the repair tried and could not re-classify; their error rows stay unrepaired for the next run. */
  trigger_repair_failed: number
}

export type DailyReconcileResult = {
  summary: ReconcileSummary
  /** `mcdo_trigger_errors` rows recorded since the lookback start. */
  triggerErrors: number
  /** Repairs made by this run (inserted + eligibility fixes + flags + client change). */
  repairs: number
  noticed: boolean
  /** Where this run's window started: the saved boundary when it was usable, else the fixed lookback. When a notice is lost and there was no
   *  usable saved boundary, the caller saves this so the next window still covers the unreported errors. */
  windowStartIso: string
  /** Where this run's window ended (a safety margin before now). The caller saves it as the next run's `sinceIso`. */
  windowEndIso: string
}

export type ReconcileDeps = {
  /** Service-role client; defaults to `createAdminClient()`. */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  client?: any
  notify?: (notice: McdoNotice) => Promise<boolean>
}

/** The window ends this long before now. `mcdo_trigger_errors.created_at` is the START time of the approval transaction that wrote the row
 *  (and app time is compared with database time), so a row can commit well after its `created_at`; ending the window a few minutes back
 *  means such a row still lands inside the NEXT window instead of below the saved boundary forever. */
export const RECONCILE_SAFETY_MARGIN_MS = 5 * 60_000

/** Fallback window when there is no usable previous boundary (first run, or an unreadable / future one). The normal window is
 *  "since the previous reconcile window end" (`sinceIso`), so a row is reported by exactly one run and a skipped day is not lost. */
export const RECONCILE_LOOKBACK_HOURS = 26

/**
 * `mcdo_reconcile()` (missing rows, eligibility drift, the McDo client id) plus a look at trigger failures recorded since
 * the previous run. Any repair, or any new `mcdo_trigger_errors` row, raises ONE `reconcile_repaired` admin notice.
 * The caller decides when it is due (first run after 06:00 PHT).
 */
export async function runDailyReconcile(args: { nowIso?: string; sinceIso?: string | null } = {}, deps: ReconcileDeps = {}): Promise<DailyReconcileResult> {
  const client = deps.client ?? createAdminClient()
  const notify = deps.notify ?? raiseMcdoNotice
  const nowMs = args.nowIso ? Date.parse(args.nowIso) : Date.now()
  const untilMs = nowMs - RECONCILE_SAFETY_MARGIN_MS
  const untilIso = new Date(untilMs).toISOString()
  const boundaryMs = args.sinceIso ? Date.parse(args.sinceIso) : NaN
  const sinceIso = new Date(Number.isFinite(boundaryMs) && boundaryMs < untilMs ? boundaryMs : nowMs - RECONCILE_LOOKBACK_HOURS * 3600_000).toISOString()
  const windowStartIso = sinceIso

  const rec = await client.rpc('mcdo_reconcile')
  if (rec.error) {
    console.error('[mcdo-form] reconcile failed', { code: rec.error.code })
    throw new Error('mcdo_reconcile failed')
  }
  const raw = (rec.data ?? {}) as Partial<ReconcileSummary>
  const summary: ReconcileSummary = {
    inserted: Number(raw.inserted ?? 0),
    to_not_eligible: Number(raw.to_not_eligible ?? 0),
    to_received: Number(raw.to_received ?? 0),
    flagged_locked: Number(raw.flagged_locked ?? 0),
    client_changed: raw.client_changed === true,
    client_unresolved: raw.client_unresolved === true,
    trigger_repaired: Number(raw.trigger_repaired ?? 0),
    trigger_repair_failed: Number(raw.trigger_repair_failed ?? 0),
  }

  const errs = await client.from('mcdo_trigger_errors').select('id', { count: 'exact', head: true }).gte('created_at', sinceIso).lt('created_at', untilIso)
  if (errs.error) {
    console.error('[mcdo-form] trigger error count failed', { code: errs.error.code })
    throw new Error('mcdo_trigger_errors read failed')
  }
  const triggerErrors = Number(errs.count ?? 0)

  const repairs = summary.inserted + summary.to_not_eligible + summary.to_received + summary.flagged_locked + summary.trigger_repaired + (summary.client_changed ? 1 : 0)
  let noticed = false
  if (repairs > 0 || triggerErrors > 0 || summary.trigger_repair_failed > 0) {
    noticed = await notify({
      kind: 'reconcile_repaired',
      title: 'McDo sending data repaired',
      body:
        `The daily check repaired McDo sending records: ${summary.inserted} missing, ${summary.to_not_eligible} no longer eligible, ` +
        `${summary.to_received} eligible again, ${summary.flagged_locked} already-sent flagged, ${summary.trigger_repaired} approval errors repaired` +
        (summary.trigger_repair_failed > 0 ? ` (${summary.trigger_repair_failed} could not be repaired yet)` : '') +
        (summary.client_changed ? ', McDo client re-linked' : '') +
        `. Approval errors recorded: ${triggerErrors}.`,
      payload: { ...summary, trigger_errors: triggerErrors },
    })
  }
  return { summary, triggerErrors, repairs, noticed, windowStartIso, windowEndIso: untilIso }
}
