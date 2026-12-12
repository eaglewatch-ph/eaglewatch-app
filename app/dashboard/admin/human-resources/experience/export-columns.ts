// app/dashboard/admin/human-resources/experience/export-columns.ts
// Client-safe (no server imports): row types + CSV column defs, shared by the
// drill-down tables and the export route.
import type { CsvColumn } from '@/lib/csv'
import { exitReasonLabel, exitSubReasonLabel } from '@/lib/experience/constants'
import type { ReturnInfo } from '@/lib/experience/boomerang'
import { accrualDirection } from '@/lib/experience/stock-decomposition'
import type { StockMonthRow } from '@/lib/experience/stock-series'
import type { TrendCsvRow } from '@/lib/experience/trend-export'
import type {
  AwardTransition, BoomerangByReason, BoomerangBySubReason, EarlyAttritionByReason, ExitTimingPoint,
  GainedRow, LostRow, MilestoneAwardRow, MilestoneRow, SubReasonYears,
} from '@/lib/experience/types'

export const GAINED_CSV_COLUMNS: CsvColumn<GainedRow>[] = [
  { header: 'Name', accessor: r => r.name },
  { header: 'Guard code', accessor: r => r.code ?? '' },
  { header: 'Hire date', accessor: r => r.hireDate },
  { header: 'Type', accessor: r => (r.isRehire ? 'Rehire' : 'New hire') },
  { header: 'Detachment', accessor: r => r.detachment },
  { header: 'EW yrs', accessor: r => r.ewYears.toFixed(1) },
  { header: 'Outside yrs', accessor: r => r.outsideYears.toFixed(1) },
  { header: 'Total yrs', accessor: r => r.totalYears.toFixed(1) },
]

/** LostRow + its boomerang classification (stamped by the export route via
 *  classifyReturn — the same function the page's KPI and `?returned=` drill
 *  use, so the CSV can never disagree with either). null = a back-out: never
 *  started, so a later stint is a first hire, not a return. */
export type LostRowWithReturn = LostRow & { returnInfo: ReturnInfo | null }

export const LOST_CSV_COLUMNS: CsvColumn<LostRowWithReturn>[] = [
  { header: 'Name', accessor: r => r.name },
  { header: 'Guard code', accessor: r => r.code ?? '' },
  { header: 'Exit date', accessor: r => r.exitDate },
  { header: 'Reason', accessor: r => exitReasonLabel(r.reason) },
  // Empty cell = sub-reason not captured (field ships 2026-08).
  { header: 'Sub-reason', accessor: r => r.subReason ? exitSubReasonLabel(r.subReason) : '' },
  { header: 'Last detachment', accessor: r => r.detachment },
  // Empty cell when the closing stint has no recorded start (unknown, not 0).
  { header: 'Tenure at exit (yrs)', accessor: r => r.tenureAtExitYears == null ? '' : r.tenureAtExitYears.toFixed(1) },
  { header: 'Total yrs lost', accessor: r => r.totalYearsLost.toFixed(1) },
  // "Too recent" (not "No") while the exit's 183-day observation window is
  // still open — the boomerang KPI's censoring rule, applied cell-by-cell.
  // Empty cell for back-outs (returnInfo null): they were never leavers, so
  // neither "Yes" nor "No" would be true of them.
  { header: 'Returned within 6 mo', accessor: r =>
    r.returnInfo == null ? '' : r.returnInfo.returned ? 'Yes' : r.returnInfo.matured ? 'No' : 'Too recent' },
  { header: 'Return date', accessor: r => r.returnInfo?.returnDate ?? '' },
]

export const MILESTONE_CSV_COLUMNS: CsvColumn<MilestoneRow>[] = [
  { header: 'Name', accessor: r => r.name },
  { header: 'Guard code', accessor: r => r.code ?? '' },
  { header: 'Detachment', accessor: r => r.detachment },
  { header: 'Milestone (yrs)', accessor: r => String(r.milestoneYears) },
  { header: 'Anniversary date', accessor: r => r.anniversaryDate },
]

/**
 * The monthly exit profile, one row per trailing-12-month bucket: how many
 * left, how long they had been here, and how many were brand new. Months are
 * left as raw `YYYY-MM` so a spreadsheet sorts them correctly. An empty median
 * cell means the month had no exit with a usable start date — NOT zero tenure
 * (the distinction the #779 fix exists to preserve), which is why `Exits` and
 * `Undated exits` ride along: median 1.2 over 3 exits is not a trend.
 *
 * The early-exit columns are the KPI tile's series. They share this export
 * rather than getting their own because they are the same grain, the same
 * trailing-12 scope and the same source rows — one monthly table beats two.
 * NOTE the last row is the CURRENT, INCOMPLETE month; the on-screen sparkline
 * drops it because a part-month RATE is noise, but a CSV reader can see the
 * `Dated exits` denominator and judge for themselves, so it is kept here.
 */
export type MonthlyExitProfileRow = ExitTimingPoint & {
  early: number
  midEarly: number
  dated: number
  earlyPct: number | null
  /** Boomerang columns (lib/experience/boomerang.ts), same trailing-12 grain:
   *  exits old enough to judge, how many of those came back within 183 days,
   *  and — for the unmatured months at the tail — returns already observed. */
  maturedExits: number
  returned: number
  recentReturned: number
  boomerangPct: number | null
}

export const EXIT_TIMING_CSV_COLUMNS: CsvColumn<MonthlyExitProfileRow>[] = [
  { header: 'Month', accessor: r => r.month },
  { header: 'Median tenure at exit (yrs)', accessor: r => r.medianTenureYears == null ? '' : r.medianTenureYears.toFixed(2) },
  { header: 'Exits', accessor: r => String(r.count) },
  { header: 'Undated exits (excluded from median)', accessor: r => String(r.unknownCount) },
  // Back-outs never started — no tenure exists, so they sit outside the
  // median (and the early/boomerang figures) permanently, unlike the fixable
  // undated column beside them.
  { header: 'Back-outs (no tenure, excluded)', accessor: r => String(r.backoutCount) },
  { header: 'Dated exits', accessor: r => String(r.dated) },
  { header: 'Early exits (<90 days)', accessor: r => String(r.early) },
  { header: 'Exits 90-180 days', accessor: r => String(r.midEarly) },
  // Empty, not 0, when no exit that month had a usable start date.
  { header: 'Early exit % of dated', accessor: r => r.earlyPct == null ? '' : r.earlyPct.toFixed(1) },
  { header: 'Exits ≥6 mo old', accessor: r => String(r.maturedExits) },
  { header: 'Returned within 6 mo', accessor: r => String(r.returned) },
  // Non-zero only for recent months: returns whose exits haven't matured yet.
  { header: 'Returned (window still open)', accessor: r => String(r.recentReturned) },
  // Empty, not 0, when none of the month's exits are old enough to judge.
  { header: 'Boomerang % of matured', accessor: r => r.boomerangPct == null ? '' : r.boomerangPct.toFixed(1) },
]

/**
 * Early attrition split by exit reason (trailing 12 months). `Early exit % of
 * dated` is the per-reason rate the chart's tooltip shows; it is empty when a
 * reason's exits are all undated, because the rate is then unknowable rather
 * than zero. Back-outs never appear (earlyAttritionByReason drops them — a
 * back-out never started, so "left early" doesn't describe them).
 */
export const EARLY_REASON_CSV_COLUMNS: CsvColumn<EarlyAttritionByReason>[] = [
  { header: 'Exit reason', accessor: r => exitReasonLabel(r.reason) },
  { header: 'Early exits (<90 days)', accessor: r => String(r.early) },
  { header: 'Exits 90-180 days', accessor: r => String(r.midEarly) },
  { header: 'Dated exits', accessor: r => String(r.dated) },
  { header: 'Undated exits (excluded)', accessor: r => String(r.undated) },
  { header: 'All exits', accessor: r => String(r.total) },
  { header: 'Early exit % of dated', accessor: r => r.pct == null ? '' : r.pct.toFixed(1) },
]

/**
 * Boomerang split by exit reason (trailing 12 months). `Boomerang % of
 * matured` divides returns by exits ≥183 days old only (the KPI's censoring
 * rule); it is empty when a reason has no matured exit — unknowable rather
 * than zero. `Returned (window still open)` carries the fresher signal for
 * reasons whose exits are mostly recent.
 */
export const BOOMERANG_REASON_CSV_COLUMNS: CsvColumn<BoomerangByReason>[] = [
  { header: 'Exit reason', accessor: r => exitReasonLabel(r.reason) },
  { header: 'Exits ≥6 mo old', accessor: r => String(r.matured) },
  { header: 'Returned within 6 mo', accessor: r => String(r.returned) },
  { header: 'Boomerang % of matured', accessor: r => r.pct == null ? '' : r.pct.toFixed(1) },
  { header: 'Recent exits (window open)', accessor: r => String(r.recent) },
  { header: 'Returned (window still open)', accessor: r => String(r.recentReturned) },
  { header: 'All exits', accessor: r => String(r.total) },
]

/**
 * Sub-reason breakdown of the Lost table's window ("Why they left"). Rows are
 * CAPTURED exits only; the export route appends one synthetic "(not
 * captured)" coverage row so the CSV totals reconcile with the Lost count on
 * screen — its Years cell is left empty (summing unknowns would imply the
 * captured rows explain them).
 */
export type SubReasonCsvRow = SubReasonYears & { isCoverageRow?: boolean }
export const SUBREASON_CSV_COLUMNS: CsvColumn<SubReasonCsvRow>[] = [
  { header: 'Sub-reason', accessor: r => r.isCoverageRow ? '(not captured)' : exitSubReasonLabel(r.subReason) },
  { header: 'Guards', accessor: r => String(r.count) },
  { header: 'Years lost', accessor: r => r.isCoverageRow ? '' : r.years.toFixed(1) },
]

/** Boomerang split by exit sub-reason (captured exits only, trailing 12
 *  months) — same column semantics as BOOMERANG_REASON_CSV_COLUMNS. */
export const BOOMERANG_SUBREASON_CSV_COLUMNS: CsvColumn<BoomerangBySubReason>[] = [
  { header: 'Exit sub-reason', accessor: r => exitSubReasonLabel(r.subReason) },
  { header: 'Exits ≥6 mo old', accessor: r => String(r.matured) },
  { header: 'Returned within 6 mo', accessor: r => String(r.returned) },
  { header: 'Boomerang % of matured', accessor: r => r.pct == null ? '' : r.pct.toFixed(1) },
  { header: 'Recent exits (window open)', accessor: r => String(r.recent) },
  { header: 'Returned (window still open)', accessor: r => String(r.recentReturned) },
  { header: 'All exits', accessor: r => String(r.total) },
]

/**
 * The row-1 stock tiles reconstructed month by month — one row per month-end,
 * the six sparklines side by side (get_experience_stock_series). Every cell
 * that the source series leaves NULL is left EMPTY rather than zeroed, for
 * the reasons lib/experience/stock-series.ts spells out: an empty roster has
 * no average, and `Experience at risk` is unknowable before the employee
 * status ledger begins. `As of` carries the exact reconstruction date (the
 * calendar month-end, or today for the in-progress month) because that, not
 * the month key, is what the numbers describe.
 *
 * Always Eagle-Watch-only — the export route deliberately ignores `?scope=`
 * for this type, because outside (prior-employer) experience has no as-of
 * encoding to reconstruct from. The page names the same caveat on the tiles.
 *
 * The row shape itself lives in lib/experience/stock-series.ts because the
 * page PDF renders the same twelve rows; this file only decides how they are
 * spelled in a CSV.
 */
export type StockSeriesCsvRow = StockMonthRow
const yrs = (v: number | null) => (v == null ? '' : v.toFixed(1))

/**
 * The monthly stock table — one row per trailing-12-month bucket, the six
 * row-1 KPI tiles side by side.
 *
 * ⚠️ ONE table behind SIX downloads. Every stock tile's expand dialog offers
 * this same CSV, so a column added here appears under all of them — which is
 * why the movement split below sits at the END, after the levels each tile
 * came for.
 *
 * The last four levels columns describe the roster AT each month-end; the
 * split columns after them describe how it GOT there from the month before.
 * They reconcile exactly against this file's own Total column:
 *
 *     Total[m] − Total[m−1]  =  ±Accrued + Joined − Left
 *
 * (`experienceDelta` is that identity, and a test pins it on the rendered CSV
 * rows.) Blank split cells mean the movement into that month is unknown — the
 * first row of the window when its predecessor reading failed — never zero
 * movement. `Accrued` is unsigned with its sign in `Accrual direction` for the
 * reason `TREND_CSV_COLUMNS` documents below: lib/csv.ts neutralizes a
 * `-`-leading cell into TEXT, which would break any SUM over the column.
 */
export const STOCK_SERIES_CSV_COLUMNS: CsvColumn<StockSeriesCsvRow>[] = [
  { header: 'Month', accessor: r => r.month },
  { header: 'As of', accessor: r => r.asOf },
  { header: 'Total experience (yrs)', accessor: r => yrs(r.totalYears) },
  { header: 'Average per guard (yrs)', accessor: r => yrs(r.avgYears) },
  { header: 'Median per guard (yrs)', accessor: r => yrs(r.medianYears) },
  { header: 'New hires % (year to date)', accessor: r => (r.newHirePct == null ? '' : r.newHirePct.toFixed(1)) },
  { header: 'Guards counted', accessor: r => String(r.counted) },
  { header: 'Unknown tenure', accessor: r => String(r.unknown) },
  { header: 'Experience at risk (yrs)', accessor: r => yrs(r.atRiskYears) },
  // ── How the total moved from the previous month (blank = unknown) ──────────
  // Magnitudes come off `deltaDisplay`, not `delta`: the identity above is
  // checked by SUMMING PRINTED CELLS, so the parts must be rounded against the
  // Total column this same table prints (see StockMonthRow.deltaDisplay). The
  // direction word follows the displayed accrual for the same reason — it must
  // describe the magnitude in the cell beside it.
  { header: 'Accrued (yrs)', accessor: r => yrs(r.deltaDisplay && Math.abs(r.deltaDisplay.accrualYears)) },
  { header: 'Accrual direction', accessor: r => (r.deltaDisplay ? accrualDirection(r.deltaDisplay.accrualYears) : '') },
  { header: 'Joined (yrs)', accessor: r => yrs(r.deltaDisplay && r.deltaDisplay.joinedYears) },
  { header: 'Guards joined', accessor: r => (r.delta ? String(r.delta.joinedCount) : '') },
  { header: 'Left (yrs)', accessor: r => yrs(r.deltaDisplay && r.deltaDisplay.leftYears) },
  { header: 'Guards left', accessor: r => (r.delta ? String(r.delta.leftCount) : '') },
  { header: 'Guards stayed', accessor: r => (r.delta ? String(r.delta.stayedCount) : '') },
]

/**
 * The Gained/Lost/Net monthly trend — the row-2 tiles' sparklines as a table,
 * trailing 12 months like the chart above them (NOT window-scoped).
 *
 * Carries the RAW figures, never the outlier-clipped ones the chart plots —
 * lib/experience/trend-export.ts states the reasoning in full. `Drawn at axis
 * edge` flags the months where the two differ, so a reader can reconcile this
 * download against the picture they exported it from.
 *
 * `Net (yrs)` is unsigned with its direction in the next column: a `-`-leading
 * cell is neutralized into TEXT by the shared formula-injection guard, which
 * would silently break any SUM over the column. Gained and Lost are both live
 * numbers, so `= gained − lost` rebuilds the signed value.
 */
export const TREND_CSV_COLUMNS: CsvColumn<TrendCsvRow>[] = [
  { header: 'Month', accessor: r => r.month },
  { header: 'Gained (yrs)', accessor: r => r.gainedYears.toFixed(1) },
  { header: 'Guards gained', accessor: r => String(r.gainedCount) },
  { header: 'Lost (yrs)', accessor: r => r.lostYears.toFixed(1) },
  { header: 'Guards lost', accessor: r => String(r.lostCount) },
  { header: 'Net (yrs)', accessor: r => r.netYears.toFixed(1) },
  { header: 'Net direction', accessor: r => r.netDirection },
  // Empty rather than "No" — a column of "No"s reads as a finding; the flag
  // matters only where it fires.
  { header: 'Drawn at axis edge on chart', accessor: r => (r.clippedOnChart ? 'Yes' : '') },
]
export const TREND_EXPORT_FILENAME = 'experience-monthly-trend'

export const GAINED_EXPORT_FILENAME = 'experience-gained'
export const LOST_EXPORT_FILENAME = 'experience-lost'
export const MILESTONE_EXPORT_FILENAME = 'experience-milestones'
export const EXIT_TIMING_EXPORT_FILENAME = 'experience-exit-timing'
export const EARLY_REASON_EXPORT_FILENAME = 'experience-early-exits-by-reason'
export const BOOMERANG_REASON_EXPORT_FILENAME = 'experience-boomerang-by-reason'
export const SUBREASON_EXPORT_FILENAME = 'experience-lost-by-subreason'
export const BOOMERANG_SUBREASON_EXPORT_FILENAME = 'experience-boomerang-by-subreason'
export const STOCK_SERIES_EXPORT_FILENAME = 'experience-monthly-stock'

// `t.at` is an ISO timestamptz — format in PHT (not a UTC slice) so the CSV
// date matches what the worklist's Stamp component displays.
const stampDate = (t: AwardTransition | null) =>
  t ? new Date(t.at).toLocaleDateString('en-CA', { timeZone: 'Asia/Manila' }) : ''
const stampBy = (t: AwardTransition | null) => t?.by ?? ''
const stampNote = (t: AwardTransition | null) => t?.note ?? ''

export const AWARDS_CSV_COLUMNS: CsvColumn<MilestoneAwardRow>[] = [
  { header: 'Name', accessor: r => r.name },
  { header: 'Guard code', accessor: r => r.code ?? '' },
  { header: 'Detachment', accessor: r => r.detachment },
  { header: 'Milestone (yrs)', accessor: r => String(r.milestoneYears) },
  { header: 'Anniversary date', accessor: r => r.anniversaryDate },
  { header: 'Status', accessor: r => r.status },
  // Roster columns mirror the on-screen Exited chip + Roster facet, so a
  // bulk sweep of exited-guard milestones can be reviewed/audited from the CSV.
  { header: 'On roster', accessor: r => (r.exited ? 'No' : 'Yes') },
  { header: 'Exit date', accessor: r => r.exited?.date ?? '' },
  { header: 'Exit reason', accessor: r => (r.exited ? exitReasonLabel(r.exited.reason) : '') },
  { header: 'Prepared by', accessor: r => stampBy(r.prepared) },
  { header: 'Prepared at', accessor: r => stampDate(r.prepared) },
  { header: 'Prepared note', accessor: r => stampNote(r.prepared) },
  { header: 'Awarded by', accessor: r => stampBy(r.awarded) },
  { header: 'Awarded at', accessor: r => stampDate(r.awarded) },
  { header: 'Awarded note', accessor: r => stampNote(r.awarded) },
  { header: 'Skipped by', accessor: r => stampBy(r.skipped) },
  { header: 'Skipped at', accessor: r => stampDate(r.skipped) },
  { header: 'Skipped note', accessor: r => stampNote(r.skipped) },
]
export const AWARDS_EXPORT_FILENAME = 'experience-awards'
