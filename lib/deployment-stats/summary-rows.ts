// lib/deployment-stats/summary-rows.ts
//
// The row registry for the Daily Report tab — the sheet-shaped table view
// (metrics down, days across, no charts). Client-safe: no supabase, no React,
// no server imports; the table component renders straight from this and the
// pure builder in ./summary-table consumes it.
//
// Section order deliberately mirrors the Google Sheet this page replaces
// ("Daily Report Computation - 2026", tab JAN-DEC 2026, audited in
// docs/brainstorms/2026-08-14-deployment-statistics-source-audit.md): a
// critical-summary block, Discipline, HR applicants, Depo Part 1 (lacking
// relievers by area), Part 2 (temporary out), Part 3 (movement in/out), Part 4
// (guard balance), then the operational rows and Makati barracks occupancy.
// The owner reads this layout every day — keep the order, keep the wording.
//
// ONE row shape covers all three kinds of row, so the builder has one code
// path: every row is a list of signed (metric, dim) TERMS plus an `op`.
//   - a plain metric row   -> one term
//   - a subtotal over dims -> N terms, op 'sum'
//   - a derived row        -> mixed signs, op 'diff' (net movement, IDOF gap)

import { coverageChipKeys } from './coverage'

export type SummaryTerm = {
  metricKey: string
  dim: string
  /** +1 adds, -1 subtracts. Only meaningful for op 'diff'. */
  sign?: 1 | -1
}

export type SummaryRowDef = {
  /** Stable id — CSV column key, React key, and the "hide empty" identity. */
  id: string
  label: string
  terms: SummaryTerm[]
  /**
   * 'sum'  — absent terms are tolerated: the row is null only when EVERY term
   *          is absent for that day (sumOrNull semantics). Right for a
   *          subtotal, where one silent dim must not blank the whole row.
   * 'diff' — EVERY term must be present or the cell is null. Right for a
   *          difference: a net computed from half the data is a lie (the rule
   *          `netSeries` already applies to the movement chart).
   */
  op: 'sum' | 'diff'
  /** 1 = a child line under its parent metric, rendered indented + muted. */
  indent?: 0 | 1
  /** Renders bold — section headline rows and the critical summary. */
  emphasis?: boolean
  /** Overrides the label-column caption when a term's units need saying. */
  hint?: string
  /** Overrides the derived "where this number comes from" line shown when
   *  the Data sources toggle is on (defaults come from the coverage
   *  registry / the Derived boilerplate). */
  sourceNote?: string
  /** Deep link rendered with the source note. Manual rows get the Manual
   *  Entry tab automatically — set these only for a better destination. */
  appHref?: string
  appLabel?: string
}

export type SummarySectionDef = {
  id: string
  title: string
  note?: string
  rows: SummaryRowDef[]
  /**
   * Barracks rooms are operator-defined dims (the Manual Entry tab stores the
   * typed room name AS the dim), so this section's rows cannot be declared
   * ahead of time — the builder expands them from whatever dims the loaded
   * range actually holds. `dynamicMetricKey` names the metric to expand.
   */
  dynamicMetricKey?: string
}

/** Only the returns the import could NOT file still overlap the spread import returns — said on the row and in its "where from" line. */
const UNFILED_OVERLAP_NOTE =
  'A return to duty the roster import filed as a movement is counted in Movement in and never appears here. Only a return it could not file (the guard has no detachment on record) is still an unfiled change here, counted on the day it was recorded, and it overlaps the ≈ movements in spread over the days since the previous import — not additive. Add this row to Movement in and those returns are counted twice. A loan returned by the nightly job, or by the Return now button, is filed as a movement and does not appear here; loans are counted in Loans started and Loans returned, not as movements in or out. Returns pressed before the button was fixed (2026-11, PR 4b) stay counted here. A loan closed without moving the guard (several loans, or the guard no longer where the loan left them) leaves the guard where they are, and the admin\'s later manual fix shows up here as an unfiled change.'

/** One term, the common case. */
function m(metricKey: string, dim: string): SummaryTerm[] {
  return [{ metricKey, dim }]
}

/** N terms of one metric, summed. */
function dims(metricKey: string, list: string[]): SummaryTerm[] {
  return list.map((dim) => ({ metricKey, dim }))
}

export const SUMMARY_SECTIONS: SummarySectionDef[] = [
  {
    id: 'summary',
    title: 'Daily summary',
    note: 'The sheet\'s critical re-derivations, recomputed from the rows below.',
    rows: [
      {
        id: 'exits',
        label: 'Total exits',
        hint: 'Resigned + dismissed + AWOL permanent',
        // 'sum', not 'diff': the three exit routes are independent, and a day
        // where only resignations were recorded is still a real exit count.
        op: 'sum',
        emphasis: true,
        terms: [
          { metricKey: 'resigned', dim: 'total' },
          { metricKey: 'dismissed', dim: 'total' },
          { metricKey: 'awol_notice', dim: '4th' },
        ],
      },
      {
        id: 'net_movement',
        label: 'Net movement (in − out)',
        op: 'diff',
        emphasis: true,
        terms: [
          { metricKey: 'movement_in', dim: 'total', sign: 1 },
          { metricKey: 'movement_out', dim: 'total', sign: -1 },
        ],
      },
      {
        id: 'idof_gap',
        label: 'IDOF gap (authorized − deployed)',
        op: 'diff',
        emphasis: true,
        hint: 'Negative = deployed above authorized. Blank before 2026-06-09 — deployed was not yet measured daily.',
        terms: [
          { metricKey: 'guard_balance', dim: 'idof_authorized', sign: 1 },
          { metricKey: 'guard_balance', dim: 'idof_deployed', sign: -1 },
        ],
      },
      {
        id: 'lacking_relievers_headline',
        label: 'Lacking relievers (4:1)',
        op: 'sum',
        emphasis: true,
        terms: m('lacking_relievers_4_1', 'total'),
      },
      {
        id: 'lacking_relievers_6_1_headline',
        label: 'Lacking relievers (6:1)',
        op: 'sum',
        emphasis: true,
        terms: m('lacking_relievers_6_1', 'total'),
      },
      {
        id: 'temporary_out_headline',
        label: 'Total temporary out',
        op: 'sum',
        emphasis: true,
        terms: m('temporary_out', 'total'),
      },
    ],
  },

  {
    id: 'discipline',
    title: 'Discipline',
    rows: [
      { id: 'resigned', label: 'Resigned', op: 'sum', emphasis: true, terms: m('resigned', 'total'), appHref: '/dashboard/admin/deployment/guard-movement', appLabel: 'Guard Movements' },
      { id: 'resigned_desirable', label: 'Desirable', op: 'sum', indent: 1, terms: m('resigned', 'desirable') },
      { id: 'resigned_undesirable', label: 'Undesirable', op: 'sum', indent: 1, terms: m('resigned', 'undesirable') },
      { id: 'dismissed', label: 'Dismissed', op: 'sum', emphasis: true, terms: m('dismissed', 'total'), appHref: '/dashboard/admin/deployment/guard-movement', appLabel: 'Guard Movements' },
      { id: 'dismissed_may_reapply', label: 'May re-apply', op: 'sum', indent: 1, terms: m('dismissed', 'may_reapply') },
      { id: 'dismissed_blacklisted', label: 'Blacklisted', op: 'sum', indent: 1, terms: m('dismissed', 'blacklisted') },
      { id: 'backout', label: 'Backout', op: 'sum', emphasis: true, terms: m('backout', 'total'), appHref: '/dashboard/admin/deployment/guard-movement', appLabel: 'Guard Movements' },
      { id: 'backout_interview', label: 'From interview', op: 'sum', indent: 1, terms: m('backout', 'interview') },
      { id: 'backout_ojt', label: 'From OJT', op: 'sum', indent: 1, terms: m('backout', 'ojt') },
      { id: 'backout_other', label: 'Other', op: 'sum', indent: 1, terms: m('backout', 'other') },
      { id: 'awol_1st', label: 'AWOL — 1st notice', op: 'sum', terms: m('awol_notice', '1st') },
      { id: 'awol_2nd', label: 'AWOL — 2nd notice', op: 'sum', terms: m('awol_notice', '2nd'), sourceNote: 'The 2nd and 3rd notice letters have no app trail — this series is hand-entered on the Manual Entry tab.' },
      { id: 'awol_3rd', label: 'AWOL — 3rd notice', op: 'sum', terms: m('awol_notice', '3rd'), sourceNote: 'The 2nd and 3rd notice letters have no app trail — this series is hand-entered on the Manual Entry tab.' },
      { id: 'awol_4th', label: 'AWOL — permanent (4th)', op: 'sum', emphasis: true, terms: m('awol_notice', '4th'), appHref: '/dashboard/admin/deployment/guard-movement', appLabel: 'Guard Movements' },
      {
        id: 'awol_open',
        label: 'Open AWOL cases',
        op: 'sum',
        hint: 'Point-in-time count, not a daily flow',
        terms: m('awol_cases_open_by_seq', 'total'),
      },
      { id: 'suspension', label: 'Suspensions', op: 'sum', emphasis: true, terms: m('suspension', 'total'), appHref: '/dashboard/admin/deployment/guard-movement', appLabel: 'Guard Movements' },
      { id: 'suspension_5d', label: '5 days', op: 'sum', indent: 1, terms: m('suspension', '5d') },
      { id: 'suspension_10d', label: '10 days', op: 'sum', indent: 1, terms: m('suspension', '10d') },
      { id: 'suspension_15d', label: '15 days', op: 'sum', indent: 1, terms: m('suspension', '15d') },
      { id: 'suspension_over_15d', label: 'Over 15 days', op: 'sum', indent: 1, terms: m('suspension', 'over_15d') },
      { id: 'suspension_deferred', label: 'Deferred', op: 'sum', indent: 1, terms: m('suspension', 'deferred') },
      { id: 'under_investigation', label: 'Under investigation', op: 'sum', terms: m('under_investigation', 'total'), appHref: '/dashboard/admin/deployment/guard-movement', appLabel: 'Guard Movements' },
      { id: 'warning', label: 'Warnings', op: 'sum', emphasis: true, terms: m('warning', 'total') },
      { id: 'warning_double', label: 'Double offence', op: 'sum', indent: 1, terms: m('warning', 'double'), sourceNote: 'The double/triple-offence split is hand-tallied on the Manual Entry tab; the app has no per-offence trail.' },
      { id: 'warning_triple', label: 'Triple offence', op: 'sum', indent: 1, terms: m('warning', 'triple'), sourceNote: 'The double/triple-offence split is hand-tallied on the Manual Entry tab; the app has no per-offence trail.' },
      { id: 'deceased', label: 'Deceased', op: 'sum', terms: m('deceased', 'total'), appHref: '/dashboard/admin/deployment/guard-movement', appLabel: 'Guard Movements' },
    ],
  },

  {
    id: 'hr',
    title: 'HR applicants',
    note: 'Not tracked in the app — hand-entered on the Manual Entry tab.',
    rows: [
      { id: 'hr_applied', label: 'Applied', op: 'sum', emphasis: true, terms: m('hr_applied', '') },
      { id: 'hr_passed', label: 'Passed', op: 'sum', terms: m('hr_passed', '') },
      { id: 'hr_failed', label: 'Failed', op: 'sum', terms: m('hr_failed', '') },
      { id: 'hr_backout', label: 'Backout', op: 'sum', terms: m('hr_backout', '') },
      { id: 'hr_backout_application', label: 'Backout from application', op: 'sum', terms: m('hr_backout_application', '') },
      { id: 'hr_referrals', label: 'Referrals', op: 'sum', terms: m('hr_referrals', '') },
      { id: 'hr_201_in_process', label: '201 files in process', op: 'sum', terms: m('hr_201_in_process', '') },
      { id: 'hr_forwarded', label: 'Forwarded to Depo', op: 'sum', emphasis: true, terms: m('hr_forwarded', '') },
    ],
  },

  {
    id: 'lacking_relievers',
    title: 'Depo Part 1 — Lacking relievers',
    rows: [
      { id: 'lr41', label: 'Lacking relievers (4:1)', op: 'sum', emphasis: true, terms: m('lacking_relievers_4_1', 'total') },
      {
        id: 'lr41_mm',
        label: 'Metro Manila',
        op: 'sum',
        indent: 1,
        terms: dims('lacking_relievers_4_1', ['mm_up_hub', 'mm_eton', 'mm_accenture', 'mm_mcdo_ncr', 'mm_others']),
      },
      { id: 'lr41_mm_up_hub', label: 'UP Hub', op: 'sum', indent: 1, terms: m('lacking_relievers_4_1', 'mm_up_hub') },
      { id: 'lr41_mm_eton', label: 'Eton Centris', op: 'sum', indent: 1, terms: m('lacking_relievers_4_1', 'mm_eton') },
      { id: 'lr41_mm_accenture', label: 'Accenture', op: 'sum', indent: 1, terms: m('lacking_relievers_4_1', 'mm_accenture') },
      { id: 'lr41_mm_mcdo_ncr', label: 'McDo NCR', op: 'sum', indent: 1, terms: m('lacking_relievers_4_1', 'mm_mcdo_ncr') },
      { id: 'lr41_mm_others', label: 'Metro Manila — others', op: 'sum', indent: 1, terms: m('lacking_relievers_4_1', 'mm_others') },
      {
        id: 'lr41_prov',
        label: 'Province',
        op: 'sum',
        indent: 1,
        terms: dims('lacking_relievers_4_1', ['prov_cavite', 'prov_pililia', 'prov_mcdo_r3', 'prov_others']),
      },
      { id: 'lr41_prov_cavite', label: 'Cavite', op: 'sum', indent: 1, terms: m('lacking_relievers_4_1', 'prov_cavite') },
      { id: 'lr41_prov_pililia', label: 'Pililia', op: 'sum', indent: 1, terms: m('lacking_relievers_4_1', 'prov_pililia') },
      { id: 'lr41_prov_mcdo_r3', label: 'McDo Region 3', op: 'sum', indent: 1, terms: m('lacking_relievers_4_1', 'prov_mcdo_r3') },
      { id: 'lr41_prov_others', label: 'Province — others', op: 'sum', indent: 1, terms: m('lacking_relievers_4_1', 'prov_others') },
      { id: 'lr61', label: 'Lacking relievers (6:1)', op: 'sum', emphasis: true, terms: m('lacking_relievers_6_1', 'total') },
      {
        id: 'lr61_mm',
        label: 'Metro Manila',
        op: 'sum',
        indent: 1,
        terms: dims('lacking_relievers_6_1', ['mm_up_hub', 'mm_eton', 'mm_accenture', 'mm_mcdo_ncr', 'mm_others']),
      },
      {
        id: 'lr61_prov',
        label: 'Province',
        op: 'sum',
        indent: 1,
        terms: dims('lacking_relievers_6_1', ['prov_cavite', 'prov_pililia', 'prov_mcdo_r3', 'prov_others']),
      },
      {
        id: 'gds_without_dayoff',
        label: 'Guards without a day off',
        op: 'sum',
        hint: 'App era is a head count; the sheet era was a formula (lacking relievers × 6). Not one series.',
        terms: m('gds_without_dayoff_4_1', ''),
      },
    ],
  },

  {
    id: 'temporary_out',
    title: 'Depo Part 2 — Temporary out',
    rows: [
      { id: 'to_total', label: 'Total temporary out', op: 'sum', emphasis: true, terms: m('temporary_out', 'total') },
      { id: 'to_sl', label: 'Sick leave', op: 'sum', indent: 1, terms: m('temporary_out', 'sl') },
      { id: 'to_el', label: 'Emergency leave', op: 'sum', indent: 1, terms: m('temporary_out', 'el') },
      { id: 'to_vl', label: 'Vacation leave', op: 'sum', indent: 1, terms: m('temporary_out', 'vl') },
      { id: 'to_ptry_mtry', label: 'Paternity / maternity', op: 'sum', indent: 1, terms: m('temporary_out', 'ptry_mtry') },
      { id: 'to_int', label: 'Interview', op: 'sum', indent: 1, terms: m('temporary_out', 'int') },
      { id: 'to_ojt', label: 'OJT', op: 'sum', indent: 1, terms: m('temporary_out', 'ojt') },
      { id: 'to_trg', label: 'Training', op: 'sum', indent: 1, terms: m('temporary_out', 'trg') },
      { id: 'to_201', label: '201 leave', op: 'sum', indent: 1, terms: m('temporary_out', '201') },
      { id: 'to_susp', label: 'Suspended', op: 'sum', indent: 1, terms: m('temporary_out', 'susp') },
      { id: 'to_ui', label: 'Under investigation', op: 'sum', indent: 1, terms: m('temporary_out', 'ui') },
      { id: 'to_awol', label: 'AWOL', op: 'sum', indent: 1, terms: m('temporary_out', 'awol') },
      { id: 'to_other', label: 'Other', op: 'sum', indent: 1, terms: m('temporary_out', 'other') },
    ],
  },

  {
    id: 'movement',
    title: 'Depo Part 3 — Movement',
    note: 'Counted on the day a movement took effect, not the day it was encoded. Only the totals compare across eras — the sheet\'s sub-rows were the encoder\'s own vocabulary, the app\'s are raw employee statuses.',
    rows: [
      { id: 'mv_in', label: 'Movement in', op: 'sum', emphasis: true, terms: m('movement_in', 'total'), appHref: '/dashboard/admin/deployment/guard-movement', appLabel: 'Guard Movements' },
      {
        id: 'mv_in_leave',
        label: 'Returned from leave',
        op: 'sum',
        indent: 1,
        terms: dims('movement_in', [
          'on_sick_leave', 'on_emergency_leave', 'on_vacation_leave', 'on_maternity_leave',
          'on_paternity_leave', 'on_training_leave', 'educational_leave', '201_leave',
          // app-era statuses (the sheet-era names above are the encoder's own vocabulary)
          'on_educational_leave', 'on_201_completion_leave',
        ]),
      },
      {
        id: 'mv_in_pipeline',
        label: 'From the pipeline',
        op: 'sum',
        indent: 1,
        terms: dims('movement_in', ['for_interview', 'for_ojt', 'new_guard', 'reserve']),
      },
      {
        id: 'mv_in_discipline',
        label: 'Returned from discipline',
        op: 'sum',
        indent: 1,
        terms: dims('movement_in', [
          'suspended', 'under_investigation', 'awol_unverified', 'awol_confirmed', 'awol_notice_sent',
          'rtb_no_case', 'rtb_transfer', 'rtb_discipline', 'awol',
          'suspended_5d', 'suspended_10d', 'suspended_15d', 'suspended_deferred',
        ]),
      },
      { id: 'mv_out', label: 'Movement out', op: 'sum', emphasis: true, terms: m('movement_out', 'total'), appHref: '/dashboard/admin/deployment/guard-movement', appLabel: 'Guard Movements' },
      {
        id: 'mv_out_leave',
        label: 'To leave',
        op: 'sum',
        indent: 1,
        terms: dims('movement_out', [
          'on_sick_leave', 'on_emergency_leave', 'on_vacation_leave', 'on_maternity_leave',
          'on_paternity_leave', 'on_training_leave', 'educational_leave', '201_leave',
          // app-era statuses (the sheet-era names above are the encoder's own vocabulary)
          'on_educational_leave', 'on_201_completion_leave',
        ]),
      },
      {
        id: 'mv_out_discipline',
        label: 'To discipline',
        op: 'sum',
        indent: 1,
        terms: dims('movement_out', [
          'suspended', 'under_investigation', 'awol_unverified', 'awol_confirmed', 'awol_notice_sent',
          'awol', 'suspended_5d', 'suspended_10d', 'suspended_15d', 'suspended_deferred',
        ]),
      },
      {
        id: 'mv_out_exit',
        label: 'To exit',
        op: 'sum',
        indent: 1,
        terms: dims('movement_out', ['resigned', 'dismissed', 'backout', 'deceased', 'awol_permanent']),
      },
      {
        id: 'mv_net',
        label: 'Net movement',
        op: 'diff',
        emphasis: true,
        terms: [
          { metricKey: 'movement_in', dim: 'total', sign: 1 },
          { metricKey: 'movement_out', dim: 'total', sign: -1 },
        ],
      },
      {
        id: 'status_unfiled',
        label: 'Status changes without a movement',
        op: 'sum',
        hint: 'Roster reseed and profile edits — the status changed but no movement was filed. Counted on the day it was recorded; there is no movement date. Returns the roster import filed as movements are in Movement in, not here; only the ones it could not file (no detachment on record) still overlap Movement in (the ≈ spread rows above): do not add the two.',
        sourceNote: UNFILED_OVERLAP_NOTE,
        terms: m('status_change_unfiled', 'total'),
        appHref: '/dashboard/admin/deployment/guard-movement',
        appLabel: 'Guard Movements',
      },
      {
        id: 'status_unfiled_duty',
        label: 'Back on duty (unfiled)',
        op: 'sum',
        indent: 1,
        hint: 'Returns the import could not file (no detachment on record). Also counted, as ≈, in Movement in over the days since the previous import — not additive. Returns it filed are in Movement in only.',
        sourceNote: UNFILED_OVERLAP_NOTE,
        terms: dims('status_change_unfiled', ['on_duty', 'borrowed']),
      },
      {
        id: 'status_unfiled_exit',
        label: 'Exits (unfiled — counted above on the sheet\'s date)',
        op: 'sum',
        indent: 1,
        terms: dims('status_change_unfiled', ['resigned', 'dismissed', 'backout', 'deceased', 'awol_permanent']),
      },
    ],
  },

  {
    id: 'loans',
    title: 'Borrowed guard loans (app only)',
    note: 'Counted from the loans themselves, so no roster import has to cover a day first.',
    rows: [
      {
        id: 'loans_started',
        label: 'Loans started',
        op: 'sum',
        emphasis: true,
        hint: 'A loan is counted on the day it started (its out date). Not part of Movement in / out: the guard stays on duty.',
        terms: m('loans_started', 'total'),
        appHref: '/dashboard/admin/deployment/guard-movement/borrowed',
        appLabel: 'Borrowed Guards',
      },
      {
        id: 'loans_returned',
        label: 'Loans returned',
        op: 'sum',
        emphasis: true,
        hint: 'On the day the loan was returned, by the nightly job or the Return now button. Not part of Movement in / out: the guard stays on duty.',
        terms: m('loans_returned', 'total'),
        appHref: '/dashboard/admin/deployment/guard-movement/borrowed',
        appLabel: 'Borrowed Guards',
      },
    ],
  },

  {
    id: 'guard_balance',
    title: 'Depo Part 4 — Guard balance',
    note: 'Dead in the sheet (all zeros in 2026) — live here from the app\'s daily KPI snapshots.',
    rows: [
      { id: 'gb_active', label: 'Active workforce', op: 'sum', emphasis: true, terms: m('guard_balance', 'active_workforce') },
      { id: 'gb_deployed', label: 'IDOF deployed', op: 'sum', terms: m('guard_balance', 'idof_deployed') },
      { id: 'gb_authorized', label: 'IDOF authorized', op: 'sum', terms: m('guard_balance', 'idof_authorized') },
      {
        id: 'gb_gap',
        label: 'Gap (authorized − deployed)',
        op: 'diff',
        emphasis: true,
        hint: 'Negative = deployed above authorized. Blank before 2026-06-09 — deployed was not yet measured daily.',
        terms: [
          { metricKey: 'guard_balance', dim: 'idof_authorized', sign: 1 },
          { metricKey: 'guard_balance', dim: 'idof_deployed', sign: -1 },
        ],
      },
    ],
  },

  {
    id: 'operations',
    title: 'Operations',
    rows: [
      { id: 'b12_total', label: 'Beyond 12 hours', op: 'sum', emphasis: true, terms: m('beyond_12h', 'total') },
      { id: 'b12_client', label: 'Client request', op: 'sum', indent: 1, terms: m('beyond_12h', 'client_request') },
      { id: 'b12_hazard', label: 'Hazard (no relief)', op: 'sum', indent: 1, terms: m('beyond_12h', 'hazard') },
      { id: 'b12_le4h', label: 'Up to 4 hours', op: 'sum', indent: 1, terms: m('beyond_12h', 'le4h') },
      { id: 'b12_gt4h', label: 'Over 4 hours', op: 'sum', indent: 1, terms: m('beyond_12h', 'gt4h') },
      { id: 'unmanned_total', label: 'Unmanned posts — fully', op: 'sum', emphasis: true, terms: m('unmanned_post', 'total_post'), appHref: '/dashboard/admin/manhour/manpower-deviation?type=unmanned', appLabel: 'Manpower Deviation' },
      { id: 'unmanned_partial', label: 'Unmanned posts — partially manned', op: 'sum', terms: m('unmanned_post', 'partial'), appHref: '/dashboard/admin/manhour/manpower-deviation?type=unmanned', appLabel: 'Manpower Deviation' },
      { id: 'unmanned_filed', label: 'Unmanned reviews filed', op: 'sum', indent: 1, terms: m('unmanned_post', 'filed'), appHref: '/dashboard/admin/manhour/manpower-deviation?type=unmanned', appLabel: 'Manpower Deviation' },
      { id: 'access_filed', label: 'Accessibility reports filed', op: 'sum', terms: m('accessibility_filed', '') },
      { id: 'access_total', label: 'Accessibility A–F', op: 'sum', emphasis: true, terms: m('accessibility_category', 'total') },
      { id: 'access_a', label: 'A', op: 'sum', indent: 1, terms: m('accessibility_category', 'a') },
      { id: 'access_b', label: 'B', op: 'sum', indent: 1, terms: m('accessibility_category', 'b') },
      { id: 'access_c', label: 'C', op: 'sum', indent: 1, terms: m('accessibility_category', 'c') },
      { id: 'access_d', label: 'D', op: 'sum', indent: 1, terms: m('accessibility_category', 'd') },
      { id: 'access_e', label: 'E', op: 'sum', indent: 1, terms: m('accessibility_category', 'e') },
      { id: 'access_f', label: 'F', op: 'sum', indent: 1, terms: m('accessibility_category', 'f') },
      { id: 'bio_total', label: 'Biometric violations', op: 'sum', emphasis: true, terms: m('biometric_violation', 'total'), appHref: '/dashboard/admin/manhour/biometrics', appLabel: 'Biometrics Audit' },
      { id: 'bio_no_in_out', label: 'No in/out', op: 'sum', indent: 1, terms: m('biometric_violation', 'no_in_out') },
      { id: 'bio_excessive_io', label: 'Excessive in/out', op: 'sum', indent: 1, terms: m('biometric_violation', 'excessive_io') },
      { id: 'bio_successive_do', label: 'Successive day-off', op: 'sum', indent: 1, terms: m('biometric_violation', 'successive_do') },
      { id: 'bio_workday_pattern', label: 'Workday pattern', op: 'sum', indent: 1, terms: m('biometric_violation', 'workday_pattern') },
      { id: 'bio_tardiness_mounting', label: 'Tardiness — guard mounting', op: 'sum', indent: 1, terms: m('biometric_violation', 'tardiness_mounting') },
      { id: 'bio_tardiness_official', label: 'Tardiness — official duty', op: 'sum', indent: 1, terms: m('biometric_violation', 'tardiness_official') },
    ],
  },

  {
    id: 'barracks',
    title: 'Makati barracks occupancy',
    note: 'Room names come from the Manual Entry tab — whatever was typed there becomes a row.',
    dynamicMetricKey: 'barracks_occupancy',
    rows: [],
  },
]

/** Every distinct metric key any row reads — the page's `loadStats` scope, so
 *  the query never over-fetches and never silently misses a row's metric. */
export function summaryMetricKeys(): string[] {
  const keys = new Set<string>()
  for (const section of SUMMARY_SECTIONS) {
    if (section.dynamicMetricKey) keys.add(section.dynamicMetricKey)
    for (const row of section.rows) for (const t of row.terms) keys.add(t.metricKey)
  }
  return [...keys].sort()
}

/** The distinct metric keys behind one row — drives its coverage badges. */
export function rowMetricKeys(row: SummaryRowDef): string[] {
  return [...new Set(row.terms.map((t) => t.metricKey))]
}

/**
 * The metric keys a row should render a CoverageChip for, deduped by
 * (quality, note) exactly the way the shared `coverageChipKeys` in
 * ./coverage does — a row summing ten dims of one metric must not show ten
 * identical chips, and a metric with nothing to say (quality 'full', no
 * note) shows none.
 *
 * Returns keys, not coverage objects: the table is built on the server and
 * handed to a client component, and `CoverageChip` looks the entry up from
 * the same registry itself — so there is no reason to serialize it twice.
 */
export function rowCoverageKeys(row: SummaryRowDef): string[] {
  return coverageChipKeys(rowMetricKeys(row))
}
