// THE coverage registry for Deployment Statistics. Client-safe — no
// `next/headers`, no supabase, no server-only imports — because client chart
// components import this directly to render "sheet era" vs "app era" badges
// and caveat text next to each metric.
//
// `note` strings are verified findings from the data-provenance investigation
// for this page, not guesses — keep them close to verbatim when editing.

import type { MetricKey } from './types'
import { EMPLOYEE_INACTIVE_STATUSES, EMPLOYEE_OUT_GUARD_TRACKER_STATUSES } from '@/lib/employee-statuses'

export type MetricQuality = 'full' | 'partial' | 'sheet_only'

export type MetricCoverage = {
  /** Human label for the metric. */
  label: string
  quality: MetricQuality
  /** First app-era day ('YYYY-MM-DD'), or null if never computed app-side. */
  appStart: string | null
  /**
   * First day the app-era series can be read at FACE VALUE — which is not the
   * same as the first day it has rows. Two sources went live before they were
   * actually in use: the status-audit trigger fired from 2026-04-28 but
   * movements weren't filed through the app until 2026-05-28 (2–3 rows/day,
   * then 395), and the demand snapshot cron ran with 3–7 day gaps until
   * 2026-06-11. Charts must draw their "app data starts" reference line here,
   * not at `appStart`, and render anything earlier muted — otherwise the
   * series appears to collapse to zero exactly where the sheet era ends.
   * Equals `appStart` for every metric without a ramp; null when `appStart` is.
   */
  reliableFrom: string | null
  /** First sheet-era day ('YYYY-MM-DD'). Omit for the normal Jan 2 start —
   *  only barracks_occupancy carries one, because the sheet began encoding it
   *  in July, months after every other row. */
  sheetStart?: string
  /** Last sheet-era day ('YYYY-MM-DD'), or null if there are no sheet rows. */
  sheetEnd: string | null
  /** One-line plain-English "where this number comes from". */
  source: string
  /** The caveat to render in the amber badge; omit when there is none. */
  note?: string
  /** dim -> display label. */
  dimLabels: Record<string, string>
  /** Named groupings of dims for stacked charts / drill-downs. */
  dimGroups?: Record<string, string[]>
}

/** Last day of the Jan 2 – Apr 30 2026 hand-encoded sheet backfill. */
export const SHEET_ERA_END = '2026-04-30'
/** First day `compute_deployment_stats()` began running nightly. */
export const APP_ERA_START = '2026-02-01'

/**
 * Consecutive duty days that make a guard "without a day off".
 *
 * 7, because day 7 of unbroken duty is the first day past the Labor Code's
 * one-rest-day-in-seven rule, and 7 is already the line the rest of the app
 * draws: `non_compliance_load()` flags `duty_streak_days >= 7`, and so does
 * `lib/deviations/load-for-guard.ts` (5-6 is the warning band). Keep this in
 * lockstep with the `p_threshold` default on `compute_gds_without_dayoff()` —
 * the SQL is the source of truth for the stored value, this constant only
 * labels it. `THRESHOLDS.fatigueDays` (14) is a separate, more severe line.
 */
export const GDS_WITHOUT_DAYOFF_THRESHOLD_DAYS = 7

// ── Shared dim-label fragments ──────────────────────────────────────────────

const MOVEMENT_APP_ERA_DIMS: Record<string, string> = {
  on_duty: 'On duty',
  borrowed: 'Borrowed',
  on_sick_leave: 'Sick leave',
  on_emergency_leave: 'Emergency leave',
  on_vacation_leave: 'Vacation leave',
  on_maternity_leave: 'Maternity leave',
  on_paternity_leave: 'Paternity leave',
  on_training_leave: 'Training leave',
  on_educational_leave: 'Educational leave',
  on_201_completion_leave: '201 completion leave',
  for_interview: 'For interview',
  for_ojt: 'For OJT',
  new_guard: 'New guard',
  reserve: 'Reserve',
  resigned: 'Resigned',
  dismissed: 'Dismissed',
  suspended: 'Suspended',
  under_investigation: 'Under investigation',
  awol_unverified: 'AWOL (unverified)',
  awol_confirmed: 'AWOL (confirmed)',
  awol_notice_sent: 'AWOL (notice sent)',
  awol_permanent: 'AWOL (permanent)',
  backout: 'Backout',
  deceased: 'Deceased',
  office_staff: 'Office staff',
  total: 'Total',
}

const MOVEMENT_SHEET_ERA_DIMS: Record<string, string> = {
  educational_leave: 'Educational leave',
  '201_leave': '201 leave (expired licence)',
  rtb_no_case: 'Returned to duty (no case)',
  rtb_transfer: 'Returned to duty (transfer)',
  rtb_discipline: 'Returned to duty (discipline)',
  awol: 'AWOL',
  suspended_5d: 'Suspension — 5 days',
  suspended_10d: 'Suspension — 10 days',
  suspended_15d: 'Suspension — 15 days',
  suspended_deferred: 'Suspension — deferred',
}

const MOVEMENT_DIMS: Record<string, string> = {
  ...MOVEMENT_APP_ERA_DIMS,
  ...MOVEMENT_SHEET_ERA_DIMS,
}

const LACKING_RELIEVERS_DIMS: Record<string, string> = {
  mm_up_hub: 'UP Hub',
  mm_eton: 'Eton Centris',
  mm_accenture: 'Accenture',
  mm_mcdo_ncr: 'McDo NCR',
  mm_others: 'Metro Manila — others',
  prov_cavite: 'Cavite',
  prov_pililia: 'Pililia',
  prov_mcdo_r3: 'McDo Region 3',
  prov_others: 'Province — others',
  total: 'Total',
}

const LACKING_RELIEVERS_GROUPS: Record<string, string[]> = {
  metroManila: ['mm_up_hub', 'mm_eton', 'mm_accenture', 'mm_mcdo_ncr', 'mm_others'],
  province: ['prov_cavite', 'prov_pililia', 'prov_mcdo_r3', 'prov_others'],
}

const HR_DIMS: Record<string, string> = { '': 'Count' }

// ── Weekly-import work (2026-10-30): sentences shared by the §1 movement metrics ──

/** The zero floor: first statistics day from which a quiet day is written as a real 0 (supabase
 *  _deployment_stat_zero_floor()). Before it the Jul 27 – Aug 12 2026 filing gap stays "no data". */
export const ZERO_FLOOR_DAY = '2026-08-13'

const ZERO_FLOOR_NOTE =
  ' From ' + ZERO_FLOOR_DAY + ' a day with nothing filed counts as a real 0; earlier quiet days stay blank (no data, not 0).'

const EXIT_NEVER_SPREAD_NOTE =
  ' Exits are never spread over days: one dated on the roster sheet arrives with the roster import and counts on its own date, so a recent day can still rise until the next import. Until then its number is only what has arrived so far, not a confirmed 0: headline totals count covered days only and say how many days are still awaiting.'

/** The one plain-English line the Data Coverage panel prints above its table. */
export const IMPORT_SPREAD_COVERAGE_LINE =
  'From ' + ZERO_FLOOR_DAY + ' a day with nothing filed shows 0 (earlier quiet days stay blank). The roster import only says that a status changed since the last import, so those changes are spread evenly over the days since the previous import and marked ≈. An import covers up to the day its roster sheet was exported, which can be earlier than the day the import ran. Days no import has covered yet are marked as awaiting.'

// ── The registry ─────────────────────────────────────────────────────────

export const METRIC_COVERAGE: Record<MetricKey, MetricCoverage> = {
  resigned: {
    label: 'Resigned',
    quality: 'full',
    appStart: '2026-04-28',
    reliableFrom: '2026-05-28',
    sheetEnd: '2026-04-30',
    source: 'Resignation movements on their effective date, plus resignations the app only knows from the roster sheet on the sheet\'s Date Resigned',
    note: 'Sheet era splits desirable/undesirable; the app captures the split from the "Desirable?" checkbox on resignation movements, filed from 2026-08-18. Days in between carry only `total` — the question was never asked, and old rows are deliberately not retro-labelled.' +
      ZERO_FLOOR_NOTE + ' The desirable / undesirable rows exist only on days an exit answered the question.' + EXIT_NEVER_SPREAD_NOTE,
    dimLabels: { total: 'Total', desirable: 'Desirable', undesirable: 'Undesirable' },
  },
  dismissed: {
    label: 'Dismissed',
    quality: 'full',
    appStart: '2026-04-28',
    reliableFrom: '2026-05-28',
    sheetEnd: '2026-04-30',
    source: 'Dismissal movements on their effective date, plus dismissals the app only knows from the roster sheet on the sheet\'s Date Dismissed',
    note: 'The daily sheet never split dismissals — may-reapply vs blacklisted exists only in the monthly Departmental KPI sheet. The app captures the split from the "May re-apply?" checkbox on dismissal movements, filed from 2026-08-24; earlier rows carry only `total` — the question was never asked, and old rows are deliberately not retro-labelled.' +
      ZERO_FLOOR_NOTE + ' The may re-apply / blacklisted rows exist only on days an exit answered the question.' + EXIT_NEVER_SPREAD_NOTE,
    dimLabels: { total: 'Total', may_reapply: 'May re-apply', blacklisted: 'Blacklisted' },
  },
  awol_notice: {
    label: 'AWOL notices',
    quality: 'partial',
    appStart: '2026-04-28',
    reliableFrom: '2026-05-28',
    sheetEnd: '2026-04-30',
    source: '`awol_notice_sent` movements (1st) on their effective date; `awol_permanent` (4th) from movements on their effective date plus AWOL-permanent exits the app only knows from the roster sheet, on the sheet\'s AWOL Date',
    note: 'The 2nd and 3rd notices are sheet-only — the `awol_notices` table that would carry a per-notice `date_sent` is still empty, so the app can only see the 1st and 4th steps of the flow. The Manual Entry tab keeps the 2nd/3rd series running by hand. A sheet-only AWOL-permanent counts on the day the guard went AWOL (the only date the sheet carries), not the day the 4th notice went out; a 1st notice the reseed brings in with no movement has no date at all and counts only under "Status changes without a movement".' +
      ZERO_FLOOR_NOTE + ' A 4th notice (AWOL permanent) is an exit and is never spread. A notice the roster import files as a movement without a trustworthy sheet AWOL Date is spread over the days since the previous import and marked ≈; with one it counts exactly on that date.',
    dimLabels: {
      '1st': '1st notice',
      '2nd': '2nd notice',
      '3rd': '3rd notice',
      '4th': '4th notice (AWOL permanent)',
    },
  },
  awol_cases_open_by_seq: {
    label: 'Open AWOL cases by notice stage',
    quality: 'partial',
    appStart: '2026-06-07',
    reliableFrom: '2026-06-07',
    sheetEnd: null,
    source: 'Open `awol_cases` as of the day, split by current notice sequence',
    note: 'The count of open cases per day is exact, but the by-sequence split uses each case\'s CURRENT sequence, so historical days show today\'s mix rather than the mix as it stood then.',
    dimLabels: {
      '0': 'No notice yet',
      '1': '1st notice',
      '2': '2nd notice',
      '3': '3rd notice',
      '4': '4th notice',
      total: 'Total',
    },
  },
  suspension: {
    label: 'Suspensions',
    quality: 'partial',
    appStart: '2026-04-28',
    reliableFrom: '2026-05-28',
    sheetEnd: '2026-04-30',
    source: 'Suspension movements on their effective date',
    note: 'Sheet era splits 5 / 10 / 15 days and deferred; app-era buckets are DERIVED from each suspension movement\'s start/end dates (inclusive day count), backfilled across the whole app era from 2026-04-28. "Deferred" has no app signal and stays sheet-only. The `total` can exceed the bucket sum: it counts every suspension movement, the buckets only those with an end date. A suspension the roster reseed brings in with no movement has no date and counts only under "Status changes without a movement". The roster import sees only each guard\'s status at export time and carries no date for leave, suspension, investigation or AWOL-unverified changes: it spreads each one evenly over the days since the previous import and marks it ≈. A leave that starts and ends between two imports is invisible, and a guard who goes out, back and out again between imports collapses into one change.' +
      ZERO_FLOOR_NOTE,
    dimLabels: {
      total: 'Total',
      '5d': '5 days',
      '10d': '10 days',
      '15d': '15 days',
      over_15d: 'Over 15 days',
      deferred: 'Deferred',
    },
  },
  under_investigation: {
    label: 'Under investigation',
    quality: 'full',
    appStart: '2026-04-28',
    reliableFrom: '2026-05-28',
    sheetEnd: '2026-04-30',
    source: 'Under-investigation movements on their effective date',
    note: 'Counted on the movement\'s effective date; one the roster import filed is spread over the days since the previous import and marked ≈. The roster import sees only each guard\'s status at export time and carries no date for leave, suspension, investigation or AWOL-unverified changes: it spreads each one evenly over the days since the previous import and marks it ≈. A leave that starts and ends between two imports is invisible, and a guard who goes out, back and out again between imports collapses into one change.' +
      ZERO_FLOOR_NOTE,
    dimLabels: {},
  },
  deceased: {
    label: 'Deceased',
    quality: 'partial',
    appStart: '2026-04-28',
    reliableFrom: '2026-05-28',
    sheetEnd: null,
    source: 'Deceased movements on their effective date',
    note: 'The roster sheet has no date-of-death column, so a death recorded only by the roster import has no date and counts only under "Status changes without a movement".' +
      ZERO_FLOOR_NOTE + EXIT_NEVER_SPREAD_NOTE,
    dimLabels: {},
  },
  warning: {
    label: 'Warnings',
    quality: 'partial',
    appStart: null,
    reliableFrom: null,
    sheetEnd: '2026-04-30',
    source: "`employee_offenses` rows with `kind='warning'`",
    note: 'No warning records exist in the app yet — all 6,017 offence rows are offences, not warnings. The app captures no warnings, so the metric writes no rows at all, not even zeros (a 0 would claim warnings were checked and none issued), and starts populating the day the first warning is recorded. The double/triple-offence split is hand-tallied on the Manual Entry tab.',
    dimLabels: { total: 'Total', double: 'Double offence', triple: 'Triple offence' },
  },
  backout: {
    label: 'Backouts',
    quality: 'full',
    appStart: '2026-04-28',
    reliableFrom: '2026-05-28',
    sheetEnd: '2026-04-30',
    source: 'Backout movements on their effective date (split by the status left behind), plus backouts the app only knows from the roster sheet on the sheet\'s Date Backed Out (total only — the sheet carries no prior status)',
    note: 'Backouts are rarely filed as movements (none in the 90 days to 2026-09-04) — they reach the app through the roster import, so the total comes from the sheet\'s dates and the interview / OJT / other split stays empty until backouts are filed as movements.' +
      ZERO_FLOOR_NOTE + EXIT_NEVER_SPREAD_NOTE,
    dimLabels: { interview: 'From interview', ojt: 'From OJT', other: 'Other', total: 'Total' },
  },
  movement_in: {
    label: 'Movement in',
    quality: 'full',
    appStart: '2026-04-28',
    reliableFrom: '2026-05-28',
    sheetEnd: '2026-04-30',
    source: 'Movements INTO duty — assignment orders and borrowings from a status that was not on duty — on their effective date, split by the status left behind',
    note: 'Sheet-era dims are the encoder\'s own vocabulary (leave types, RTB reasons, suspension durations); app-era dims are raw employee statuses. The `total` line is comparable across eras — individual dims are not. Counted on the day the movement took effect, not the day it was encoded. The app recorded almost no movements 27 Jul – 12 Aug 2026 (a filing gap): those days read low or blank and stay blank, because they are before the zero floor. The roster import sees only each guard\'s status at export time and carries no date for leave, suspension, investigation or AWOL-unverified changes: it spreads each one evenly over the days since the previous import and marks it ≈. A leave that starts and ends between two imports is invisible, and a guard who goes out, back and out again between imports collapses into one change.' +
      ZERO_FLOOR_NOTE + ' Returns to duty the roster import filed as a movement (a guard moved from a leave, discipline or other out-status back to on duty or borrowed, with a detachment on record) are counted here as ordinary movements in. Any it could not file ARE counted here, as ≈, spread over the days since the previous import; those also appear in Status changes without a movement, so never add the two.',
    dimLabels: MOVEMENT_DIMS,
    // Grouped by the status the guard came FROM.
    dimGroups: {
      leave_return: ['on_sick_leave', 'on_emergency_leave', 'on_vacation_leave', 'on_maternity_leave',
        'on_paternity_leave', 'on_training_leave', 'on_educational_leave', 'on_201_completion_leave',
        'educational_leave', '201_leave'],
      pipeline: ['for_interview', 'for_ojt', 'new_guard', 'reserve'],
      discipline_return: ['suspended', 'under_investigation', 'awol_unverified', 'awol_confirmed',
        'awol_notice_sent', 'rtb_no_case', 'rtb_transfer', 'rtb_discipline', 'awol',
        'suspended_5d', 'suspended_10d', 'suspended_15d', 'suspended_deferred'],
      duty: ['on_duty', 'borrowed'],
    },
  },
  movement_out: {
    label: 'Movement out',
    quality: 'full',
    appStart: '2026-04-28',
    reliableFrom: '2026-05-28',
    sheetEnd: '2026-04-30',
    source: 'Movements OUT of duty — from on duty to a leave, discipline or exit status — on their effective date, split by the status moved to',
    note: 'Sheet-era dims are the encoder\'s own vocabulary; app-era dims are raw employee statuses. The `total` line is comparable across eras — individual dims are not. Counted on the day the movement took effect, not the day it was encoded (an AWOL-unverified flip on the day after the missed return). The app recorded almost no movements 27 Jul – 12 Aug 2026 (a filing gap): those days read low or blank and stay blank, because they are before the zero floor. The roster import sees only each guard\'s status at export time and carries no date for leave, suspension, investigation or AWOL-unverified changes: it spreads each one evenly over the days since the previous import and marks it ≈. A leave that starts and ends between two imports is invisible, and a guard who goes out, back and out again between imports collapses into one change.' +
      ZERO_FLOOR_NOTE,
    dimLabels: MOVEMENT_DIMS,
    // Grouped by the status the guard moved TO.
    dimGroups: {
      leave: ['on_sick_leave', 'on_emergency_leave', 'on_vacation_leave', 'on_maternity_leave',
        'on_paternity_leave', 'on_training_leave', 'on_educational_leave', 'on_201_completion_leave',
        'educational_leave', '201_leave'],
      discipline: ['suspended', 'under_investigation', 'awol_unverified', 'awol_confirmed',
        'awol_notice_sent', 'awol', 'suspended_5d', 'suspended_10d', 'suspended_15d',
        'suspended_deferred'],
      exit: ['resigned', 'dismissed', 'backout', 'deceased', 'awol_permanent'],
      duty: ['on_duty', 'borrowed'],
    },
  },
  status_change_unfiled: {
    label: 'Status changes without a movement',
    quality: 'partial',
    appStart: '2026-04-28',
    reliableFrom: '2026-05-28',
    sheetEnd: null,
    source: 'Employee status changes with no movement filed at that moment — the roster import and manual profile edits — counted on the day they were recorded',
    note: 'These carry no movement date, so this is the one row on the page counted on the day of encoding. Exits among them are ALSO counted on their sheet exit date in the rows above; suspensions and notices among them appear nowhere else — filing them as movements is what makes them count. Returns to duty the roster import filed as movements are counted in Movement in and not here. A loan that ends, by the nightly job or by the Return now button, is returned as a filed movement, so it is not counted here either. Returns pressed before the button was fixed (2026-11, PR 4b) stay counted here. A loan closed without moving the guard (several loans, or the guard no longer where the loan left them) leaves the guard where they are, and the admin\'s later manual fix shows up here as an unfiled change. Loans are counted in Loans started and Loans returned, not as movements. Returns it could not file (no detachment on record) are ALSO counted, as ≈, in Movement in (spread over the days since the previous import): this row overlaps them, so never add the two.' +
      ZERO_FLOOR_NOTE,
    dimLabels: MOVEMENT_APP_ERA_DIMS,
    dimGroups: {
      duty: ['on_duty', 'borrowed'],
      exit: ['resigned', 'dismissed', 'backout', 'deceased', 'awol_permanent'],
    },
  },
  loans_started: {
    label: 'Loans started',
    quality: 'full',
    // The first loan ever filed in production is effective 2026-06-03 (the day returns were first stamped).
    appStart: '2026-06-03',
    // Loans are exact counts from the first loan; the zero floor only decides blank vs 0 (see the note).
    reliableFrom: '2026-06-03',
    sheetEnd: null,
    source: "Borrowed-guard loans counted on the day they started (their out date), from the loans themselves",
    note: 'A loan is not a movement in or out: the guard stays on duty, so loans are counted only here. A loan that brings a guard back from leave is also counted in Movement in, as before: the two answer different questions, so never add them. Cancelled, withdrawn, pending and needs-review loans are not counted; a loan cancelled later leaves this figure when the day is recomputed. Each day also stores the split by borrowing detachment (the Loans by borrowing detachment card): every loan counts in exactly one detachment, so the split is exact and adds up to this total; a loan with no detachment on record is its own "No detachment on record" row. Before ' + ZERO_FLOOR_DAY + ' a day is written only when it has a loan, so quiet days there are blank.' +
      ZERO_FLOOR_NOTE,
    dimLabels: { total: 'Total' },
  },
  loans_returned: {
    label: 'Loans returned',
    quality: 'full',
    appStart: '2026-06-03',
    // Loans are exact counts from the first loan; the zero floor only decides blank vs 0 (see the note).
    reliableFrom: '2026-06-03',
    sheetEnd: null,
    source: 'Borrowed-guard loans counted on the day they were returned (the nightly return or the Return now button), from the loans themselves',
    note: 'A loan is not a movement in or out: the guard stays on duty, so loans are counted only here. A loan that brings a guard back from leave is also counted in Movement in, as before: the two answer different questions, so never add them. A loan closed without moving the guard (the guard on leave, or moved by an order) still counts as returned, because the loan ended. Cancelled, withdrawn, pending and needs-review loans are not counted; a loan cancelled after it was returned leaves both loan figures when the day is recomputed. Each day also stores the split by borrowing detachment (the Loans by borrowing detachment card): every loan counts in exactly one detachment, so the split is exact and adds up to this total; a loan with no detachment on record is its own "No detachment on record" row. Before ' + ZERO_FLOOR_DAY + ' a day is written only when it has a return, so quiet days there are blank.' +
      ZERO_FLOOR_NOTE,
    dimLabels: { total: 'Total' },
  },
  temporary_out: {
    label: 'Temporary out',
    quality: 'full',
    appStart: '2026-05-04',
    reliableFrom: '2026-06-11',
    sheetEnd: '2026-04-30',
    source: 'Daily `demand_snapshots` status columns, summed org-wide',
    note: 'The sheet only encoded 8 of the 12 buckets, so the app-era `total` sits above the sheet-era `total` by construction.',
    dimLabels: {
      trg: 'Training',
      '201': '201 leave',
      susp: 'Suspended',
      int: 'Interview',
      ojt: 'OJT',
      sl: 'Sick leave',
      el: 'Emergency leave',
      vl: 'Vacation leave',
      ui: 'Under investigation',
      ptry_mtry: 'Paternity / maternity',
      awol: 'AWOL',
      other: 'Other',
      total: 'Total',
    },
  },
  lacking_relievers_4_1: {
    label: 'Lacking relievers (4:1)',
    quality: 'full',
    appStart: '2026-05-04',
    reliableFrom: '2026-06-11',
    sheetEnd: '2026-04-30',
    source: 'Per-detachment shortfall of required-vs-actual relievers at 4:1, clamped at zero and summed per client group',
    dimLabels: LACKING_RELIEVERS_DIMS,
    dimGroups: LACKING_RELIEVERS_GROUPS,
  },
  lacking_relievers_6_1: {
    label: 'Lacking relievers (6:1)',
    quality: 'full',
    appStart: '2026-05-04',
    reliableFrom: '2026-06-11',
    sheetEnd: '2026-04-30',
    source: 'Per-detachment shortfall of required-vs-actual relievers at 6:1, clamped at zero and summed per client group',
    dimLabels: LACKING_RELIEVERS_DIMS,
    dimGroups: LACKING_RELIEVERS_GROUPS,
  },
  gds_without_dayoff_4_1: {
    label: 'Guards without a day off',
    quality: 'partial',
    appStart: '2026-04-27',
    reliableFrom: '2026-04-27',
    sheetEnd: '2026-04-30',
    source: `Distinct guards whose consecutive duty streak reaches ${GDS_WITHOUT_DAYOFF_THRESHOLD_DAYS} days AND began after an observed rest day`,
    note: 'An undercount by design. A guard is counted only when we can SEE the rest day before the streak began — a streak that merely starts where the DTR data starts (a new detachment onboarding, a filing gap) proves nothing and is excluded. Separately, the two eras are NOT on the same scale: the sheet row is a formula (lacking relievers x 6), the app figure is a real head count. Do not read them as one continuous series.',
    dimLabels: HR_DIMS,
  },
  guard_balance: {
    label: 'Guard balance',
    quality: 'full',
    appStart: '2026-04-11',
    reliableFrom: '2026-04-11',
    sheetEnd: null,
    source: 'Copied from the existing daily KPI snapshots',
    note: 'IDOF deployed has no recorded value for most days before 2026-06-09 (and active workforce starts 2026-04-29) — those lines, and the authorized − deployed gap derived from deployed, are simply absent there.',
    dimLabels: {
      active_workforce: 'Active workforce',
      idof_deployed: 'IDOF deployed',
      idof_authorized: 'IDOF authorized',
    },
  },
  beyond_12h: {
    label: 'Beyond 12 hours',
    quality: 'full',
    appStart: '2026-04-28',
    reliableFrom: '2026-04-28',
    sheetEnd: '2026-04-30',
    source: '`duty_extensions` for the day',
    note: 'Client-request vs hazard is a PROXY: the reason field is guard free text, so we split on whether relief arrived. The hour buckets (up to 4h / over 4h) are a SEPARATE split of the same extensions — do not add the two splits together.',
    dimLabels: {
      client_request: 'Client request',
      hazard: 'Hazard (no relief)',
      le4h: 'Up to 4 hours',
      gt4h: 'Over 4 hours',
      total: 'Total',
    },
    dimGroups: {
      byReason: ['client_request', 'hazard'],
      byDuration: ['le4h', 'gt4h'],
    },
  },
  unmanned_post: {
    label: 'Unmanned posts',
    quality: 'partial',
    appStart: '2026-05-16',
    reliableFrom: '2026-05-16',
    sheetEnd: '2026-04-30',
    source: '`unmanned_post_reviews` for the day, swept nightly',
    note: 'Trustworthy from 2026-07-29 onward, when the nightly unmanned-materialize sweep took over. BEFORE that date the rows were written only when an admin happened to load Manpower Deviation, and that page read DTR through an unpaginated query — so the earlier era is BOTH missing whole days (2026-07-14 to 07-20 have none at all) and inflated on the days it does cover (07-21 stored 102 against 73 real gaps). Do not compare the two eras.',
    dimLabels: { total_post: 'Fully unmanned', partial: 'Partially manned', filed: 'Reviews filed' },
  },
  biometric_violation: {
    label: 'Biometric violations',
    quality: 'partial',
    appStart: '2026-02-02',
    reliableFrom: '2026-02-02',
    sheetEnd: null,
    source: '`biometric_violations` for the work date',
    note: 'Only one biometric import has ever run, covering 2 – 17 February 2026. Everything outside that window is absent, not zero.',
    dimLabels: {
      excessive_io: 'Excessive in/out',
      successive_do: 'Successive day-off',
      workday_pattern: 'Workday pattern',
      no_in_out: 'No in/out',
      tardiness_mounting: 'Tardiness — guard mounting',
      tardiness_official: 'Tardiness — official duty',
      total: 'Total',
    },
  },
  accessibility_category: {
    label: 'Accessibility categories',
    quality: 'sheet_only',
    appStart: null,
    reliableFrom: null,
    // Audited 2026-08-18: the sheet's A–F rows were never filled in — not a
    // single cell all year (the sheet TOTAL row is a formula over blanks).
    // There is no sheet history to backfill.
    sheetEnd: null,
    source: 'Manual Entry tab only',
    note: 'The sheet never actually encoded A–F (its rows are blank all year), and no A–F category exists in the app — travel time is free text. The series starts when values are hand-entered on the Manual Entry tab.',
    dimLabels: { a: 'A', b: 'B', c: 'C', d: 'D', e: 'E', f: 'F', total: 'Total' },
  },
  accessibility_filed: {
    label: 'Accessibility reports filed',
    quality: 'full',
    appStart: '2026-04-27',
    reliableFrom: '2026-04-27',
    sheetEnd: null,
    source: 'Count of accessibility reports submitted that day',
    note: "An app-era proxy for the sheet's A–F breakdown, not the same measure." +
      ' From ' + ZERO_FLOOR_DAY + ' a day with no report filed counts as 0; earlier days with none are blank.',
    dimLabels: HR_DIMS,
  },
  hr_applied: {
    label: 'HR — applied',
    quality: 'sheet_only',
    appStart: null,
    reliableFrom: null,
    sheetEnd: '2026-04-30',
    source: 'Hand-encoded in the sheet',
    note: 'The recruitment funnel is not tracked in the app (deferred module O10) — hand-entered on the Manual Entry tab to keep the series running.',
    dimLabels: HR_DIMS,
  },
  hr_passed: {
    label: 'HR — passed',
    quality: 'sheet_only',
    appStart: null,
    reliableFrom: null,
    sheetEnd: '2026-04-30',
    source: 'Hand-encoded in the sheet',
    note: 'The recruitment funnel is not tracked in the app (deferred module O10) — hand-entered on the Manual Entry tab to keep the series running.',
    dimLabels: HR_DIMS,
  },
  hr_failed: {
    label: 'HR — failed',
    quality: 'sheet_only',
    appStart: null,
    reliableFrom: null,
    sheetEnd: '2026-04-30',
    source: 'Hand-encoded in the sheet',
    note: 'The recruitment funnel is not tracked in the app (deferred module O10) — hand-entered on the Manual Entry tab to keep the series running.',
    dimLabels: HR_DIMS,
  },
  hr_backout: {
    label: 'HR — backout',
    quality: 'sheet_only',
    appStart: null,
    reliableFrom: null,
    // Audited 2026-08-18: unlike its HR siblings, the sheet's Backout row was
    // never filled in — blank all year. (hr_backout_application is a
    // different row and DID load.) There is no sheet history to backfill.
    sheetEnd: null,
    source: 'Manual Entry tab only',
    note: 'The sheet never actually encoded this row (blank all year), and the recruitment funnel is not tracked in the app (deferred module O10). The series starts when values are hand-entered on the Manual Entry tab.',
    dimLabels: HR_DIMS,
  },
  hr_referrals: {
    label: 'HR — referrals',
    quality: 'sheet_only',
    appStart: null,
    reliableFrom: null,
    sheetEnd: '2026-04-30',
    source: 'Hand-encoded in the sheet',
    note: 'The recruitment funnel is not tracked in the app (deferred module O10) — hand-entered on the Manual Entry tab to keep the series running.',
    dimLabels: HR_DIMS,
  },
  hr_201_in_process: {
    label: 'HR — 201 files in process',
    quality: 'sheet_only',
    appStart: null,
    reliableFrom: null,
    sheetEnd: '2026-04-30',
    source: 'Hand-encoded in the sheet',
    note: 'The recruitment funnel is not tracked in the app (deferred module O10) — hand-entered on the Manual Entry tab to keep the series running.',
    dimLabels: HR_DIMS,
  },
  hr_backout_application: {
    label: 'HR — backout from application',
    quality: 'sheet_only',
    appStart: null,
    reliableFrom: null,
    sheetEnd: '2026-04-30',
    source: 'Hand-encoded in the sheet',
    note: 'The recruitment funnel is not tracked in the app (deferred module O10) — hand-entered on the Manual Entry tab to keep the series running.',
    dimLabels: HR_DIMS,
  },
  hr_forwarded: {
    label: 'HR — forwarded to Depo',
    quality: 'sheet_only',
    appStart: null,
    reliableFrom: null,
    sheetEnd: '2026-04-30',
    source: 'Hand-encoded in the sheet',
    note: 'The recruitment funnel is not tracked in the app (deferred module O10) — hand-entered on the Manual Entry tab to keep the series running.',
    dimLabels: HR_DIMS,
  },
  barracks_occupancy: {
    label: 'Makati barracks occupancy',
    quality: 'sheet_only',
    appStart: null,
    reliableFrom: null,
    // Audited 2026-08-18: the sheet only began encoding barracks occupancy in
    // July (per-occupant 1s), months after the Jan–Apr era every other sheet
    // row lives in. Backfilled by 20260819001000.
    sheetStart: '2026-07-08',
    sheetEnd: '2026-08-13',
    source: 'Hand-encoded in the sheet (8 Jul – 13 Aug 2026 only)',
    note: 'Room-level occupancy is not tracked in the app. The sheet encoded it only from 8 Jul to 13 Aug 2026 (one row per occupant) — hand-entered per room on the Manual Entry tab from here on (the room name typed there becomes the series label).',
    // The four sheet-era room-group + shift keys (renamed from the room hosts'
    // names by 20261014120000, #1455). Manual-entry room dims stay free-form:
    // the room name typed on the Manual Entry tab IS the dim, and dimLabel()
    // falls back to the raw dim for anything not mapped here.
    dimLabels: {
      room_1234_ds: 'Rooms 1–4 — day shift',
      room_1234_ns: 'Rooms 1–4 — night shift',
      room_1567_ds: 'Rooms 1, 5–7 — day shift',
      room_1567_ns: 'Rooms 1, 5–7 — night shift',
    },
  },
}

// ── Closed dimension sets (D2) ───────────────────────────────────────────────
// For a metric whose rows come from ONE grouped count (§1 of compute_deployment_stats),
// a day that has the metric's anchor row but no row for a dim of its CLOSED set
// really had zero of that dim — the SQL only writes the dims that occurred. The
// shaping layer (chart-data.ts `closedDimZeroRows`) turns those gaps into 0 so
// charts, the Daily Report, KPI sums and CSV all agree; this is the ONE place the
// sets are listed. A dim outside its metric's set is never filled (it stays
// unknown/absent), and so is every ANSWERED-ONLY split below.

/** The 13 statuses a guard leaves duty to (leave + discipline) — the roster import files exactly these. */
export const OUT_STATUS_DIMS: readonly string[] = EMPLOYEE_OUT_GUARD_TRACKER_STATUSES
/** The 5 permanent exits (resigned, dismissed, backout, awol_permanent, deceased). */
export const EXIT_STATUS_DIMS: readonly string[] = EMPLOYEE_INACTIVE_STATUSES
/** Pipeline statuses a guard can be assigned from. */
export const PIPELINE_STATUS_DIMS: readonly string[] = ['new_guard', 'for_interview', 'for_ojt', 'reserve']
/** Statuses that count as on duty. */
export const ON_DUTY_DIMS: readonly string[] = ['on_duty', 'borrowed']
/** The status-left-behind split of a backout. */
export const BACKOUT_SPLIT_DIMS: readonly string[] = ['interview', 'ojt', 'other']

export type ClosedDimSet = {
  /** 'total': the day's `total` row proves the metric was computed that day.
   *  'any': the metric has no total — any row of the set on that day is the proof. */
  anchor: 'total' | 'any'
  dims: readonly string[]
}

/**
 * Metric → its closed dim set. App-source rows only (sheet-era rows use the
 * encoder's own vocabulary and are never zero-filled). The 1a scalars with a
 * single `total` dim (resigned, dismissed, suspension, under_investigation,
 * deceased) need no entry: SQL writes their total on every day it computes.
 */
export const CLOSED_DIM_SETS: Readonly<Record<string, ClosedDimSet>> = {
  // movement_out dims are the status moved TO: leave + discipline + the five exits.
  movement_out: { anchor: 'total', dims: [...OUT_STATUS_DIMS, ...EXIT_STATUS_DIMS] },
  // movement_in dims are the status left behind: leave + discipline + pipeline.
  movement_in: { anchor: 'total', dims: [...OUT_STATUS_DIMS, ...PIPELINE_STATUS_DIMS] },
  // status_change_unfiled dims are the NEW status of an unfiled change.
  status_change_unfiled: {
    anchor: 'total',
    dims: [...ON_DUTY_DIMS, ...OUT_STATUS_DIMS, ...PIPELINE_STATUS_DIMS, ...EXIT_STATUS_DIMS],
  },
  backout: { anchor: 'total', dims: BACKOUT_SPLIT_DIMS },
  // 1st and 4th notice are computed together; 2nd/3rd are sheet/manual only.
  awol_notice: { anchor: 'any', dims: ['1st', '4th'] },
}

/** The closed dims of a metric (empty when it has none). */
export function closedDimsFor(metricKey: string): readonly string[] {
  return CLOSED_DIM_SETS[metricKey]?.dims ?? []
}

/** True when `dim` is in the metric's closed set (so absent-with-anchor means 0). */
export function isClosedDim(metricKey: string, dim: string): boolean {
  return closedDimsFor(metricKey).includes(dim)
}

/**
 * Splits that are answered by a checkbox: SQL writes them only on days that
 * have at least one ANSWERED row (older rows were never asked and are not
 * retro-labelled), so absent means unknown — never zero. Pair with the "Not
 * split" remainder (chart-data.ts NOT_SPLIT_KEY) to show the rest of the total.
 */
export const ANSWERED_ONLY_SPLITS: Readonly<Record<string, readonly string[]>> = {
  resigned: ['desirable', 'undesirable'],
  dismissed: ['may_reapply', 'blacklisted'],
  suspension: ['5d', '10d', '15d', 'over_15d'],
}

/** Metrics where a period total is a STOCK (point-in-time level), not a FLOW
 *  (count of events) — summing across a week/month is meaningless for these,
 *  the default aggregate should be an average instead. See bucketByGranularity
 *  in shape.ts and defaultAggregateFor below. */
export const STOCK_METRICS: ReadonlySet<string> = new Set([
  'guard_balance',
  'awol_cases_open_by_seq',
  'temporary_out',
  'lacking_relievers_4_1',
  'lacking_relievers_6_1',
  'gds_without_dayoff_4_1',
])

export function defaultAggregateFor(key: string): 'sum' | 'avg' {
  return STOCK_METRICS.has(key) ? 'avg' : 'sum'
}

export function coverageFor(key: string): MetricCoverage | undefined {
  return (METRIC_COVERAGE as Record<string, MetricCoverage>)[key]
}

export function isSheetOnly(key: string): boolean {
  return coverageFor(key)?.quality === 'sheet_only'
}

/**
 * Filter metric keys down to the ones worth a CoverageChip, deduped by
 * (quality, note) — a row summing ten dims of one metric must not show ten
 * identical chips, and a metric with nothing to say (quality 'full', no
 * note) shows none. Shared by the Daily Report rows and the KPI rows.
 */
export function coverageChipKeys(keys: string[]): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const key of keys) {
    const coverage = coverageFor(key)
    if (!coverage) continue
    if (coverage.quality === 'full' && !coverage.note) continue
    const sig = `${coverage.quality}::${coverage.note ?? ''}`
    if (seen.has(sig)) continue
    seen.add(sig)
    out.push(key)
  }
  return out
}

/** dim -> display label for a metric. Falls back to the raw dim when
 *  unmapped — never throw; the DB can hold dims the registry hasn't caught
 *  up with yet. */
export function dimLabel(key: string, dim: string): string {
  return coverageFor(key)?.dimLabels[dim] ?? dim
}
