// lib/sa-payroll/compliance-inputs.ts
//
// The ONE loader behind the Compliance page, the Open duties tab and both CSV actions: roster × periods ×
// deadlines × DMC rows × first-sound-off anchor, folded through `computeObligations`. It used to live inline in
// the Compliance page; moving it here means every surface reads the same cells.
//
// A failed read is UNKNOWN, never empty: every input goes through a strict reader, and any failure comes back as
// `{ ok:false, reason:'unavailable', failed:[…] }` so the page can say "can't load" and the CSV actions can reject.
// `no_roster` / `no_periods` mean the reads SUCCEEDED and the answer is genuinely empty.

import 'server-only'
import type { SupabaseClient } from '@supabase/supabase-js'
import { selectAllInChunks } from '@/lib/supabase/chunked-in'
import { readSaRoster, readFirstSoundoffDates, type SaRosterRow } from './roster'
import { readSaPeriods, currentSaPeriod, filterSaPeriods, preferSaBatch, saPeriodWindowKey, type SaPeriod } from './periods'
import { computeObligations, type DmcEvidence, type ObligationCell } from './obligations'

export type DmcRowWithReview = DmcEvidence & { reviewed_at: string | null }

export type ComplianceInputs = {
  roster: SaRosterRow[]
  allPeriods: SaPeriod[]
  /** displayed: elapsed, newest first, <= windowSize */
  periods: SaPeriod[]
  currentPeriod: SaPeriod | null
  /** computeObligations over displayed + current */
  cells: ObligationCell[]
  dmcRows: DmcRowWithReview[]
}

export type InputFailure = 'roster' | 'periods' | 'deadlines' | 'dmc_rows' | 'first_soundoff'

export type ComplianceInputsResult =
  | { ok: true; inputs: ComplianceInputs }
  // GENUINELY empty: the reads succeeded. 'no_periods' = the REQUESTED SCOPE has no elapsed period AND no included current period.
  | { ok: false; reason: 'no_roster' | 'no_periods' }
  // a read failed: the page says so, the CSV rejects
  | { ok: false; reason: 'unavailable'; failed: InputFailure[] }

export async function loadComplianceInputs(
  supabase: SupabaseClient,
  a: {
    windowSize: number
    today: string
    includeCurrent: boolean
    /** already-loaded canonical periods (Task 6 loads them first to resolve a requested period); skips that read */
    allPeriods?: SaPeriod[]
  },
): Promise<ComplianceInputsResult> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const db = supabase as any
  const failed: InputFailure[] = []

  const [rosterRes, periodsRes] = await Promise.all([
    readSaRoster(supabase),
    a.allPeriods ? Promise.resolve({ ok: true as const, periods: a.allPeriods }) : readSaPeriods(supabase),
  ])
  if (!rosterRes.ok) failed.push('roster')
  if (!periodsRes.ok) failed.push('periods')
  // A failed read must never fall through to no_roster / no_periods.
  if (!rosterRes.ok || !periodsRes.ok) return { ok: false, reason: 'unavailable', failed }

  const roster = rosterRes.roster
  if (roster.length === 0) return { ok: false, reason: 'no_roster' }

  // ONE row per window, batch-2 twin preferred (idempotent on the output of readSaPeriods). buildBacklog counts per
  // candidate cell, so candidates built from raw twin rows would double-count every duty: never feed twins in.
  const allPeriods = filterSaPeriods(preferSaBatch(periodsRes.periods))

  // Only ELAPSED periods are displayed: an SA cannot be non-compliant for the period they are currently working.
  const periods = allPeriods.filter((p) => p.end_date < a.today).slice(0, a.windowSize)
  const currentPeriod = a.includeCurrent ? currentSaPeriod(allPeriods, a.today) : null
  if (periods.length === 0 && !currentPeriod) return { ok: false, reason: 'no_periods' }

  const inScope = [...periods, ...(currentPeriod ? [currentPeriod] : [])]
  const saIds = roster.map((r) => r.id)
  const periodIds = inScope.map((p) => p.id)
  const periodStarts = [...new Set(inScope.map((p) => p.start_date))]

  const [deadlineRows, dmcRows, firstRes] = await Promise.all([
    selectAllInChunks<{ id: string; dmc_submission_date: string | null }>(periodIds, (chunk) =>
      db.from('payroll_periods').select('id, dmc_submission_date').in('id', chunk),
    ).catch((e) => { console.error('[sa-payroll] deadline read failed', e); return null }),
    // Matched by WINDOW, not period id — see the DmcEvidence note in obligations.ts. Filtering on period_start
    // catches the DMC rows that point at the twin payroll_periods row this list didn't keep.
    selectAllInChunks<DmcRowWithReview>(saIds, (chunk) =>
      db.from('v_sa_payroll_dmc_rows')
        .select('id, sa_id, period_start, period_end, review_status, submitted_at, reviewed_at')
        .in('sa_id', chunk)
        .in('period_start', periodStarts),
    ).catch((e) => { console.error('[sa-payroll] DMC rows read failed', e); return null }),
    // Left-censoring anchor: periods that ended before an SA's first sound-off are pre-data, not owed.
    readFirstSoundoffDates(supabase, saIds),
  ])
  if (!deadlineRows) failed.push('deadlines')
  if (!dmcRows) failed.push('dmc_rows')
  if (!firstRes.ok) failed.push('first_soundoff')
  if (!deadlineRows || !dmcRows || !firstRes.ok) return { ok: false, reason: 'unavailable', failed }

  const deadlines: Record<string, string | null> = Object.fromEntries(
    deadlineRows.map((r) => [r.id, r.dmc_submission_date ?? null]),
  )
  const cells = computeObligations({
    saIds, periods: inScope, dmcs: dmcRows, deadlines, firstActivityBySa: firstRes.dates, today: a.today,
  })

  return { ok: true, inputs: { roster, allPeriods, periods, currentPeriod, cells, dmcRows } }
}

/**
 * `${start}|${end}` -> every payroll_periods.id of that window (both batches), to match reminders: their payload carries
 * either twin's id. Read ONLY by the Compliance CSV (the page and the Open duties tab never need it). Advisory: null = the read
 * failed, so the CSV's Last-reminder cells are 'unknown' — it is not an input, the rest of the file stays right. It is NOT used to
 * resolve a requested `?period=` id (open-duty-period does that independently, so it works for ids outside the window).
 */
export async function loadTwinIdsByWindow(supabase: SupabaseClient, periodStarts: string[]): Promise<Map<string, string[]> | null> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const db = supabase as any
  try {
    const twins = await selectAllInChunks<{ id: string; start_date: string; end_date: string }>(periodStarts, (chunk) =>
      db.from('payroll_periods').select('id, start_date, end_date').in('start_date', chunk))
    const out = new Map<string, string[]>()
    for (const t of twins) {
      const k = saPeriodWindowKey(t)
      out.set(k, [...(out.get(k) ?? []), t.id])
    }
    return out
  } catch (e) {
    console.error('[sa-payroll] twin period ids read failed', e)
    return null
  }
}
