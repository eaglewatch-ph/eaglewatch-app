// lib/sa-payroll/unsubmitted-digest.ts
//
// Weekly reminder to each SA listing every payroll period they still owe a
// Weekly Accomplishment DMC for. Runs Monday mornings; one message per SA
// covering all their outstanding periods rather than one per period, so an SA
// four periods behind gets a single actionable list instead of four cards.
//
// The obligation set comes from computeObligations (roster × periods), NOT from
// the draft rows in sa_payroll_dmcs — see lib/sa-payroll/obligations.ts for why
// that distinction is the whole point: an SA who never opened a period has no
// row at all, and querying the table would make the worst offender look clean.
//
// Sending is delegated to sendUnsubmittedNudge, shared with the queue's per-row
// Nudge button, so the two can never disagree on copy, dedup or channel gating.

import type { SupabaseClient } from '@supabase/supabase-js'
import { todayPHT } from '@/lib/datetime/pht'
import { selectAllInChunks } from '@/lib/supabase/chunked-in'
import { getNotificationMeta } from '@/lib/notifications/registry'
import { readSaPeriods, type SaPeriod } from './periods'
import { readFirstSoundoffDates, readSaRoster } from './roster'
import { saLedgerPairKey, type SaLedgerPair } from './ledger-batch'
import { openDutyCountsForPairs } from './open-duty-counts'
import {
  computeObligations,
  owedBySa,
  type DmcEvidence,
} from './obligations'
import { DIGEST_LOOKBACK_PERIODS, selectLookbackPeriods } from './unsubmitted-shared'
import {
  UNSUBMITTED_NUDGE_KIND,
  loadTodaysNudgeKeys,
  sendUnsubmittedNudge,
  type NudgePeriod,
} from './unsubmitted-nudge'

// Moved to ./unsubmitted-shared (clock-free, so the Open duties page can reach them without this module's `todayPHT()` fallback); re-exported for existing importers.
export { DIGEST_LOOKBACK_PERIODS, selectLookbackPeriods }

export type UnsubmittedDigestOutcome = {
  fired: boolean
  saCount: number
  /** SAs that actually received something. */
  notifiedSaCount: number
  notified: number
  emailed: number
  /** Owed (SA, period) cells found across the whole roster. */
  owedCells: number
  /** SAs with an obligation but no reachable account — the real blocker. */
  unreachable: number
  errors: number
  skippedReason: 'registry_disabled' | 'empty_roster' | 'no_elapsed_period' | null
}

/* eslint-disable @typescript-eslint/no-explicit-any */

/** Pure: shape an obligation cell into the nudge's period payload.
 *  `openDuties` (when the caller computed a ledger) tells the SA which periods
 *  need sound-off fixes before Submit will unlock. */
export function toNudgePeriod(cell: {
  period: SaPeriod
  deadline: string | null
  overdue: boolean
}, openDuties?: number): NudgePeriod {
  return {
    periodId: cell.period.id,
    periodCode: cell.period.period_code,
    startDate: cell.period.start_date,
    endDate: cell.period.end_date,
    deadline: cell.deadline,
    overdue: cell.overdue,
    ...(openDuties !== undefined ? { openDuties } : {}),
  }
}

/** IMPURE runner the cron calls. Service-role client.
 *
 *  Per-SA failures are counted, never thrown — one bad employees row must not
 *  starve the rest of the roster. Top-level query failures DO throw so
 *  withCronHealth records the run as failed rather than as a silent no-op. */
export async function runSaPayrollUnsubmittedDigest(
  sb: SupabaseClient,
  opts: { today?: string } = {},
): Promise<UnsubmittedDigestOutcome> {
  const s = sb as any
  const today = opts.today ?? todayPHT()

  const base: UnsubmittedDigestOutcome = {
    fired: false, saCount: 0, notifiedSaCount: 0, notified: 0, emailed: 0,
    owedCells: 0, unreachable: 0, errors: 0, skippedReason: null,
  }

  // Registry kill-switch checked up front so a disabled kind costs one query,
  // not a full roster + ledger sweep.
  const meta = await getNotificationMeta('personal', UNSUBMITTED_NUDGE_KIND)
  if (!meta.enabled) return { ...base, skippedReason: 'registry_disabled' }

  // Strict readers: a FAILED read throws (withCronHealth records the run failed) instead of masquerading as an empty
  // roster / no elapsed period. Only a successful read of nothing reaches the skip reasons below.
  const [rosterRead, periodsRead] = await Promise.all([readSaRoster(sb), readSaPeriods(sb)])
  if (!rosterRead.ok) throw new Error('SA roster read failed')
  if (!periodsRead.ok) throw new Error('SA periods read failed')
  const roster = rosterRead.roster
  const allPeriods = periodsRead.periods
  if (roster.length === 0) return { ...base, skippedReason: 'empty_roster' }

  // Newest-first from readSaPeriods; take the most recent ELAPSED ones.
  const elapsed = selectLookbackPeriods(allPeriods, today)
  if (elapsed.length === 0) return { ...base, skippedReason: 'no_elapsed_period' }

  const periodIds = elapsed.map((p) => p.id)
  const periodStarts = elapsed.map((p) => p.start_date)
  const saIds = roster.map((r) => r.id)

  const [deadlineRows, dmcRows, empRows, firstRead] = await Promise.all([
    (async () => {
      const { data, error } = await s.from('payroll_periods')
        .select('id, dmc_submission_date').in('id', periodIds)
      if (error) throw new Error(`payroll_periods fetch failed: ${error.message}`)
      return (data ?? []) as { id: string; dmc_submission_date: string | null }[]
    })(),
    // Read the flattened view and match by WINDOW, not by period id: every SA
    // window has a twin row in payroll_periods and the DMCs all point at one
    // batch's twins, so an id filter built from the SURVIVING twins can return
    // nothing — and every SA would then be emailed about periods they had
    // already submitted. Filtering on period_start catches both twins.
    selectAllInChunks<DmcEvidence>(saIds, (chunk) =>
      s.from('v_sa_payroll_dmc_rows')
        .select('id, sa_id, period_start, period_end, review_status, submitted_at')
        .in('sa_id', chunk)
        .in('period_start', periodStarts)),
    selectAllInChunks<{ id: string; email: string | null; user_id: string | null; linked_user_ids: string[] | null }>(
      saIds,
      // pii-read: service-role — cron-only; s is the service-role client built by withCronHealth
      (chunk) => s.from('employees').select('id, email, user_id, linked_user_ids').in('id', chunk),
    ),
    // Left-censoring anchor: never chase a period that ended before the SA's
    // first sound-off — there was nothing to submit.
    readFirstSoundoffDates(sb, saIds),
  ])
  // A partial map would read as 'no pre-data exemption' and remind SAs about periods that predate their data.
  if (!firstRead.ok) throw new Error('SA first sound-off read failed')
  const firstActivityBySa = firstRead.dates

  const deadlines: Record<string, string | null> = Object.fromEntries(
    deadlineRows.map((r) => [r.id, r.dmc_submission_date ?? null]),
  )
  const empById = new Map(empRows.map((e) => [e.id, e]))

  const cells = computeObligations({ saIds, periods: elapsed, dmcs: dmcRows, deadlines, firstActivityBySa, today })
  const alreadyNudged = await loadTodaysNudgeKeys(sb, today)

  // One strict scan over EVERY owed (SA, period) — uncapped, so the oldest periods
  // the digest chases are annotated too — so each listed period can say whether
  // Submit is blocked by incomplete duties. Advisory — an unavailable scan (null,
  // or a throw) degrades to the un-annotated copy rather than skipping the digest.
  const owedPairs: SaLedgerPair[] = roster.flatMap((sa) =>
    owedBySa(cells, sa.id).map((c) => ({
      saId: sa.id, periodStart: c.period.start_date, periodEnd: c.period.end_date,
    })))
  let openDutyByPair = new Map<string, number>()
  if (owedPairs.length > 0) {
    try {
      const counts = await openDutyCountsForPairs(sb, owedPairs, Date.now())
      if (counts) openDutyByPair = counts
    } catch (e) {
      console.warn('[sa-payroll-unsubmitted-digest] open-duty annotation failed', { error: e })
    }
  }

  const out: UnsubmittedDigestOutcome = { ...base, fired: true, saCount: roster.length }

  for (const sa of roster) {
    const owed = owedBySa(cells, sa.id)
    if (owed.length === 0) continue
    out.owedCells += owed.length

    try {
      const emp = empById.get(sa.id)
      // Multi-login SAs keep several auth accounts against one employees row.
      const userIds = [...new Set(
        [sa.user_id, emp?.user_id, ...((emp?.linked_user_ids ?? []) as string[])].filter(Boolean) as string[],
      )]
      const res = await sendUnsubmittedNudge(sb, {
        saId: sa.id,
        saName: sa.full_name,
        saEmail: emp?.email ?? null,
        userIds,
        periods: owed.map((c) => toNudgePeriod(
          c,
          openDutyByPair.get(saLedgerPairKey({
            saId: sa.id, periodStart: c.period.start_date, periodEnd: c.period.end_date,
          })),
        )),
        alreadyNudged,
      })
      if (res.skipped === 'no_account') out.unreachable++
      if (res.notified > 0) out.notifiedSaCount++
      out.notified += res.notified
      out.emailed += res.emailed
    } catch (e) {
      out.errors++
      console.error('[sa-payroll-unsubmitted-digest] SA failed', { saId: sa.id, error: e })
    }
  }

  return out
}
