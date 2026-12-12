// lib/dashboard/anomalies/rules/sa-incomplete-duties.ts
//
// Two groups, both of which block or endanger real pay, so both are `danger`:
//  1. OPEN DUTIES — one list item per Security Assistant who has an open sound-off (a Start with no End within 24h, or
//     an End with no Start) in the current period (while still owed) or in any of the last 12 finished periods that
//     are still unsubmitted. Open duties count 0 hours and block Submit. An SA still on shift (Start under 24h old) is
//     NOT one. Built by loadAnomalyInputs + scanAnomalyBacklog (the two steps of loadAnomalyBacklog) — the SAME pipeline as the Open
//     duties tab, so card and tab agree.
//  2. DRIFT — an approved DMC whose ledger fingerprint no longer equals the one stored at approval, OR any day the approver
//     ticked whose content changed since (the backstop for the approve re-check's residual window and for any edit after
//     approval; days catch findings / ratings / visits that move no hours). Approvals whose days cannot be re-checked (the
//     approver's account was removed, or none of the ticks are the approver's) make the result `partial`: the card never
//     shows "clear" for a payroll nobody could check. Service-role read, bounded to the
//     approved DMCs in that same lookback, cached 60s; see approved-drift.ts. It needs only the compliance inputs, so it
//     starts the moment they exist and runs CONCURRENTLY with the open-duty scan (cost fix (f): the card's critical path
//     is the longer of the two, not their sum).
//
// The dashboard CARD shows only label/subtitle/count/drillHref (AnomaliesCard never renders `items`), so the subtitle
// states the units ("4 SAs with 9 open sound-offs; 2 approved payrolls changed after approval; 1 approved payroll with days changed
// after approval") and the item list lives
// on the drill page (app/dashboard/admin/anomalies/sa-incomplete-duties/page.tsx), which calls buildSaIncompleteDuties
// with `expandDrift`.
//
// Unknown is never zero: inputs/scan/unknown cell → `unavailable: true`; drift unavailable → counts still show with a
// red note, and with nothing else to show the card is `unavailable`; a rule slower than the timeout is `unavailable`.
//
// Access: compute() re-checks canUseSaPayrollAdmin itself (not only via visibleWhen), so the service-role drift read
// cannot run for a restricted admin from ANY caller.

import 'server-only'
import type { SupabaseClient } from '@supabase/supabase-js'
import type { AnomalyRule, AnomalyResult, AnomalyCtx } from '../types'
import { getAdminAccess } from '@/lib/admin-rbac/access'
import { createAdminClient, hasAdminClient } from '@/lib/supabase/admin'
import { canUseSaPayrollAdmin } from '@/lib/sa-payroll/admin-access'
import { SA_INCOMPLETE_DRILL_PATH } from '@/lib/sa-payroll/anomaly-paths'
import { loadAnomalyInputs, scanAnomalyBacklog, openDutyItems, plural } from '@/lib/sa-payroll/open-duty-anomaly'
import { scanApprovedDriftCached, driftItems, isSystemicDrift } from '@/lib/sa-payroll/approved-drift'
import { loadPendingRequests } from '@/lib/sa-payroll/corrections/pending'
import { pendingBySa } from '@/lib/sa-payroll/corrections/request-state'
import { withTimeout } from '../with-timeout'

const KEY = 'sa-incomplete-duties'
const LABEL = 'SA incomplete duties'

/** Budget = round trips × hosted RTT (~80 ms) + CPU; Task 6 measures it. On timeout the card is `unavailable`. */
export const SA_INCOMPLETE_TIMEOUT_MS = 8_000
export const SA_INCOMPLETE_DRILL_TIMEOUT_MS = 25_000
/** The waiting-requests side-read has its OWN short budget, inside the rule's: a slow annotation must not make the whole card unavailable. */
export const SA_WAITING_READ_TIMEOUT_MS = 1_500

const EMPTY_OK: AnomalyResult = {
  key: KEY, label: LABEL, classification: 'manhour',
  count: 0, severity: 'ok', items: [], drillHref: SA_INCOMPLETE_DRILL_PATH,
}

/** An approved payroll that could not be day-checked, for the drill page (named by SA, grouped by reason). */
export type DayUnverifiableItem = { dmcId: string; name: string; periodCode: string; reason: 'approver_removed' | 'no_approver_ticks' }
export type SaIncompleteDetail = { result: AnomalyResult; systemicDriftCount: number | null; legacyCount: number; dayUnverifiable: DayUnverifiableItem[] }
// Results are built fresh per call (never a shared object) so a caller mutating one cannot poison a later render.
const emptyOk = (): SaIncompleteDetail => ({ result: { ...EMPTY_OK, items: [] }, systemicDriftCount: null, legacyCount: 0, dayUnverifiable: [] })
const unavailable = (): SaIncompleteDetail => ({ result: { ...EMPTY_OK, items: [], unavailable: true }, systemicDriftCount: null, legacyCount: 0, dayUnverifiable: [] })

/** A fix request waiting for review is context on an open duty, never a fix: the duty still counts and still blocks Submit. */
export function withPendingNote(subText: string, waiting: number): string {
  return waiting === 0 ? subText : `${subText} · ${waiting} fix ${waiting === 1 ? 'request' : 'requests'} waiting for review`
}

type Ctx = { supabase: SupabaseClient; today: string; nowMs: number }

/** The side-read, raced against its own timer. Never rejects: a throw or a timeout is the same as a failed read ({ ok: false }). */
async function readWaiting(supabase: SupabaseClient): Promise<Awaited<ReturnType<typeof loadPendingRequests>>> {
  try {
    return await withTimeout(loadPendingRequests(supabase), SA_WAITING_READ_TIMEOUT_MS)
  } catch {
    return { ok: false }
  }
}
type Opts = { expandDrift?: boolean; fresh?: boolean; timeoutMs?: number }

async function run(ctx: Ctx, opts: Opts): Promise<SaIncompleteDetail> {
  const access = await getAdminAccess()
  if (!canUseSaPayrollAdmin(access)) return emptyOk()

  const loaded = await loadAnomalyInputs(ctx.supabase, { today: ctx.today })
  if (loaded.status === 'unavailable') return unavailable()
  if (loaded.status === 'empty') return emptyOk()   // nothing to scan: the drift read (service role) never starts

  const { inputs, candidates } = loaded
  // Start the drift scan now and let it overlap the open-duty scan. It is wrapped so it can NEVER reject on its own: if the
  // open-duty scan throws or comes back unavailable first, nobody awaits it and a bare rejection would be unhandled.
  const driftRun = (async () => {
    try {
      return { ok: true as const, value: await scanApprovedDriftCached(
        hasAdminClient() ? createAdminClient() : null,
        { dmcRows: inputs.dmcRows, periods: inputs.allPeriods },
        ctx.nowMs,
        { fresh: opts.fresh },
      ) }
    } catch (error) {
      return { ok: false as const, error }
    }
  })()

  const backlog = await scanAnomalyBacklog(ctx.supabase, { inputs, candidates, nowMs: ctx.nowMs })
  if (backlog.status !== 'ok') return unavailable()

  const { rows } = backlog
  const nameBySa = new Map(inputs.roster.map((s) => [s.id, s.full_name]))
  const dutyItems = openDutyItems(rows, nameBySa)
  const saCount = dutyItems.length

  // Side annotation: the waiting-request counts per SA. Read ONCE, only when there is an open-duty item to annotate, and it
  // overlaps the drift scan. This is the one deliberate exception to "a failed read is unknown, never zero": the anomaly is about
  // open duties, so a failed side-read leaves the items unannotated (no invented number) and does NOT mark the card unavailable.
  const waitingRun = saCount > 0 ? readWaiting(ctx.supabase) : null

  const driftOutcome = await driftRun
  if (!driftOutcome.ok) throw driftOutcome.error   // same as before: buildSaIncompleteDuties logs it and answers `unavailable`
  const drift = driftOutcome.value
  const pending = waitingRun ? await waitingRun : null
  if (pending && !pending.ok) console.error('[anomaly] sa-incomplete-duties: waiting-requests read failed')
  const waitingBySa = pending?.ok ? pendingBySa(pending.items) : {}
  if (drift.status === 'unavailable' && dutyItems.length === 0) return unavailable()

  const ledgerCount = drift.status === 'ok' ? drift.drifted.filter((d) => d.ledgerChanged).length : 0
  const dayOnlyCount = drift.status === 'ok' ? drift.drifted.length - ledgerCount : 0
  const driftedCount = ledgerCount + dayOnlyCount
  const systemic = drift.status === 'ok' && isSystemicDrift(drift)
  const unverifiable: DayUnverifiableItem[] = drift.status === 'ok'
    ? drift.dayUnverifiable.map((u) => ({ dmcId: u.dmcId, name: nameBySa.get(u.saId) ?? '(unknown SA)', periodCode: u.periodCode, reason: u.reason }))
    : []
  const items = [
    ...dutyItems.map((i) => ({ ...i, subText: withPendingNote(i.subText ?? '', waitingBySa[i.id] ?? 0) })),
    ...(drift.status === 'ok' ? driftItems(drift.drifted, nameBySa, { collapse: systemic && !opts.expandDrift }) : []),
  ]

  const parts: string[] = []
  if (rows.length > 0) parts.push(`${saCount} ${plural(saCount, 'SA', 'SAs')} with ${rows.length} open ${plural(rows.length, 'sound-off', 'sound-offs')}`)
  if (ledgerCount > 0) {
    parts.push(`${ledgerCount} approved ${plural(ledgerCount, 'payroll', 'payrolls')} changed after approval${systemic ? ' — likely a settings change or a data correction' : ''}`)
  }
  if (dayOnlyCount > 0) parts.push(`${dayOnlyCount} approved ${plural(dayOnlyCount, 'payroll', 'payrolls')} with days changed after approval`)
  if (unverifiable.length > 0) parts.push(`${unverifiable.length} approved ${plural(unverifiable.length, 'payroll', 'payrolls')} couldn't be day-checked`)
  if (drift.status === 'unavailable') parts.push('approved-payroll change check unavailable right now')
  const legacyCount = drift.status === 'ok' ? drift.legacyCount : 0
  let subtitleTone: AnomalyResult['subtitleTone'] = 'danger'
  // Only the unverifiable note to show: neutral, not red (nothing is known to be wrong; it is just unchecked).
  if (parts.length === 1 && unverifiable.length > 0) subtitleTone = 'info'
  if (parts.length === 0 && legacyCount > 0) {
    parts.push(`${legacyCount} approved ${plural(legacyCount, 'payroll was', 'payrolls were')} approved before change-checking and can't be re-checked`)
    subtitleTone = 'info'
  }

  const count = rows.length + driftedCount
  return {
    result: {
      ...EMPTY_OK,
      count,
      severity: count > 0 ? 'danger' : 'ok',
      items,
      // An unchecked approval means a count of 0 is NOT a clear (AnomaliesCard shows the amber "partial" chip instead of the green check).
      ...(unverifiable.length > 0 ? { partial: true } : {}),
      ...(parts.length > 0 ? { subtitle: parts.join('; '), subtitleTone } : {}),
    },
    systemicDriftCount: systemic ? ledgerCount : null,
    legacyCount,
    dayUnverifiable: unverifiable,
  }
}

/** Shared by the card (compute) and the drill page. Never throws: any failure or timeout is `unavailable`. */
export async function buildSaIncompleteDuties(ctx: Ctx, opts: Opts = {}): Promise<SaIncompleteDetail> {
  try {
    return await withTimeout(run(ctx, opts), opts.timeoutMs ?? SA_INCOMPLETE_TIMEOUT_MS)
  } catch (error) {
    // A timeout or a real bug (schema drift, a thrown loader) would otherwise grey the card with no trace anywhere.
    console.error('[sa-incomplete-duties] rule failed or timed out', { error })
    return unavailable()
  }
}

export const saIncompleteDutiesRule = {
  key: KEY,
  label: LABEL,
  classification: 'manhour',
  visibleWhen: canUseSaPayrollAdmin,

  // nowMs is REQUIRED here: both callers (load.ts and the drill page) run in the request render graph and pass
  // getRequestNow(); a caller that forgets it fails tsc instead of silently reading the wall clock. The method-syntax
  // declaration in AnomalyRule keeps this assignable to AnomalyRule[] (parameter bivariance).
  async compute(ctx: AnomalyCtx & { nowMs: number }): Promise<AnomalyResult> {
    return (await buildSaIncompleteDuties({ supabase: ctx.supabase, today: ctx.today, nowMs: ctx.nowMs })).result
  },
} satisfies AnomalyRule
