// lib/deployment-stats/kpi-rows.ts
//
// The hand-written metadata layer for the Departmental KPIs tab: department
// order + per-row aggregate semantics, emphasis, and — the point of the tab —
// a plain-English "where this number comes from" for every row of the
// DEPARTMENTAL KPI'S sheet (whose parsed values live in ./kpi-sheet-data,
// generated). Client-safe: no supabase, no React, no server imports.
//
// Source texts follow one pattern: what the department counts → where the app
// tracks the nearest equivalent → why the two differ. The discrepancy figures
// are VERIFIED findings (2026-08-18, KPI sheet vs monthly aggregates of
// deployment_stat_daily on the live DB) — keep them close to verbatim when
// editing. The KPI sheet's numbers are the departments' own reckonings; they
// are close to, but deliberately never merged with, the app's Daily Report
// sums (blending measures with different bases is the trap the statistics
// pages exist to avoid).

import type { KpiSheetFormat } from './kpi-sheet-data'

const STATS = '/dashboard/admin/deployment/statistics'

export type KpiAgg = 'sum' | 'avg'

export type KpiRowMeta = {
  /** What the year Total column holds. 'sum' for flows (counts of events),
   *  'avg' for stocks (point-in-time levels) and percent rows. */
  agg: KpiAgg
  /** Bold row — the sheet's TOTAL lines and headline aggregates. */
  emphasis?: boolean
  /** Where this row's numbers come from — required for every row. */
  source: string
  /** Deep link to the app surface that carries the nearest equivalent. */
  appHref?: string
  /** Link caption, e.g. 'Daily Report — Backouts'. */
  appLabel?: string
  /** Metric keys whose CoverageChip this row should carry. Defaults from
   *  the row's KPI_APP_FILL def terms; set explicitly to widen or silence. */
  coverageKeys?: string[]
}

export type KpiDepartmentDef = {
  /** Department label exactly as the sheet spells it. */
  dept: string
  note?: string
}

/** Sheet order. The builder groups rows under these; a department that gains
 *  rows in a future re-import but is missing here still renders (appended in
 *  sheet order) — this list only adds notes and asserts intent. */
export const KPI_DEPARTMENTS: KpiDepartmentDef[] = [
  { dept: 'HR', note: 'Recruitment and manpower pipeline, as HR reports it.' },
  { dept: 'Deployment', note: 'Post coverage, duty extensions, and guard movement, as Deployment reports it.' },
  { dept: 'Discipline', note: 'Exits and disciplinary actions, as Discipline reports it.' },
  { dept: 'Accounting', note: 'Billing-side headcount and paperwork measures, as Accounting reports it.' },
  { dept: 'Operations' },
  { dept: 'Management', note: 'Older Management-tracked rows — the live successors sit in the Deployment block above.' },
]

// ── Shared source-text fragments ────────────────────────────────────────────

const O10 =
  'The recruitment funnel is not tracked in the app (deferred module O10), so there is no app series to compare.'

const LACK_PRE_ORIENTATION =
  `Guards on duty without completed pre-orientation, as tallied by HR — a monthly level, so the year column averages it. ${O10}`

const EXPIRED_201 =
  "Guards' expired documents of this type — the backlog at month-end, a level (the year column averages the months). The sheet never encoded it (blank for all four years); the app fills it from the Expiring Files Overview → \"Expired documents — monthly history\" table, so this row and that table always show the same numbers."

const IDOF =
  'Monthly count of client-authorized headcount (IDOF) changes, per Deployment. The app rolls the IDOF ledger (Clients → IDOF ledger) up monthly from Jun 2026 — earlier ledger months are dominated by the one-time baseline import and stay sheet-encoded.'

const NET_MOVEMENT =
  "Deployment's monthly movement ledger: new/re-applied deployments and returns to duty in, temporary/permanent exits and the IDOF net out. The app's Movements tab tracks movement in/out daily from employee status transitions (totals comparable from 28 May 2026 onward), but its categories don't line up one-to-one with these rows, so the two are not merged."

const TURNOVER =
  "Discipline's turnover percentage (exits over headcount — the sheet does not document the exact formula, and its 'old' and 'new' versions overlap through 2024–25 with different results). Not recomputed by the app. The year column shows the average of the encoded months."

const DEMAND =
  "Relievers still lacking at this guard-to-reliever ratio — Deployment's demand figure, a monthly level (year column averages it; the sheet's own 'Diff' cell was this same 2026 running average). App equivalent: 'Lacking relievers' on the Daily Report, computed per detachment from daily demand snapshots vs authorized headcount since 4 May 2026."

const LACKING_RELIEVER_MGMT =
  "Management's original lacking-relievers row — superseded by the Deployment 'Demand' row above from Sep 2024 (same measure, continued under a new name). Deliberately NOT auto-filled: the live Demand rows carry the series, and filling both would print the same number twice. App equivalent: 'Lacking relievers' on the Daily Report."

const SEVENTH_DAY =
  'One-off Jun–Aug 2024 study of 7th-day (rest-day) duty. Related app metric: "Guards without a day off" on the Daily Report — a different, stricter measure (bounded duty streaks of 7+ days), so the study numbers are not comparable to it.'

// ── The registry ────────────────────────────────────────────────────────────

export const KPI_ROW_META: Record<string, KpiRowMeta> = {
  // ── HR ──
  'hr.forwarded_to_predepo': {
    agg: 'sum',
    emphasis: true,
    source:
      "Applicants HR forwarded to pre-deployment that month. The Daily Report carries a daily 'Forwarded to Depo' series (hand-entered on Manual Entry); its monthly sums run close but not equal — Jan 2026 is 86 here vs 81 there — because HR counts on its own date basis. The two are kept separate.",
    appHref: `${STATS}/summary`,
    appLabel: 'Daily Report — HR applicants',
  },
  'hr.1st_p_o': {
    agg: 'avg',
    source:
      'Guards holding their first Promotion Order — a monthly level HR encoded through Apr 2024 only. Promotion orders now live on employee profiles in the app, but no monthly rollup metric exists yet.',
  },
  'hr.active_guards': {
    agg: 'avg',
    emphasis: true,
    source:
      "Month-end active-guard headcount per HR. App equivalent: 'Guard balance → Active workforce' on the Daily Report, from the app's daily KPI snapshots (11 Apr 2026 onward). A level, so the year column shows the average.",
    appHref: `${STATS}/summary`,
    appLabel: 'Daily Report — Guard balance',
  },
  'hr.lack_pre_orientation.1st_day': { agg: 'avg', source: LACK_PRE_ORIENTATION },
  'hr.lack_pre_orientation': {
    agg: 'avg',
    source: `${LACK_PRE_ORIENTATION} This row has no name in the sheet itself — it sits unlabeled under the '1st day' line.`,
  },
  'hr.lack_pre_orientation_2': {
    agg: 'avg',
    source: `${LACK_PRE_ORIENTATION} This row has no name in the sheet itself — it sits unlabeled under the '1st day' line.`,
  },
  'hr.lack_pre_orientation.2nd_day': { agg: 'avg', source: LACK_PRE_ORIENTATION },
  'hr.lack_pre_orientation.beyond_control': { agg: 'avg', source: LACK_PRE_ORIENTATION },
  'hr.lack_pre_orientation_3': {
    agg: 'avg',
    source: `${LACK_PRE_ORIENTATION} This row has no name in the sheet itself — it sits unlabeled under the 'Beyond control' line.`,
  },
  'hr.supv_trg_variance': {
    agg: 'avg',
    source: `Supervisor training variance per HR — the sheet does not document the basis. Not tracked in the app. A monthly level, so the year column averages it.`,
  },
  'hr.supv_trg_variance_2': {
    agg: 'avg',
    source:
      'Supervisor training variance per HR — the sheet does not document the basis, and this row sits unlabeled under it. Not tracked in the app.',
  },
  'hr.applied.total_gds': {
    agg: 'sum',
    emphasis: true,
    source:
      "Guard applicants for the month, per HR. The Daily Report's 'Applied' series (hand-entered on Manual Entry) is a different, smaller tally — Jan 2026 is 585 here vs 363 there — so the two are kept separate rather than merged.",
    appHref: `${STATS}/summary`,
    appLabel: 'Daily Report — HR applicants',
  },
  'hr.applied.passing_ratio': {
    agg: 'avg',
    source:
      "Share of applicants who passed screening, per HR. The 'passed' count behind the ratio is not in this sheet, so the app cannot recompute it. The year column averages the encoded months.",
  },

  // ── Deployment ──
  'deployment.unmanned_post.12_hours': {
    agg: 'sum',
    source:
      "Posts left fully unmanned for a 12-hour shift, as counted by Deployment. The app's 'Unmanned posts' metric counts per-post gap-days from filed unmanned reviews (nightly sweep since 29 Jul 2026) and runs orders of magnitude higher — Jul 2026 is 5 here vs 1,828 there — different units, so the series are kept separate.",
    appHref: `${STATS}/operations`,
    appLabel: 'Operations — Unmanned posts',
  },
  'deployment.unmanned_post.partial': {
    agg: 'sum',
    source:
      "Partially-manned posts, as counted by Deployment. App equivalent: 'Unmanned posts — partially manned' on the Operations tab — same caveat as the 12-hours row: the app counts per-post gap-days, a different unit.",
    appHref: `${STATS}/operations`,
    appLabel: 'Operations — Unmanned posts',
  },
  'deployment.unmanned_post.total': {
    agg: 'sum',
    emphasis: true,
    source: 'Sum of the 12-hours and partial rows, as the sheet printed it.',
  },
  'deployment.beyond_12_hours_duty.hazard_5_12_hrs': {
    agg: 'sum',
    source:
      "Duty extensions of 5–12 hours where no relief arrived (hazard), per Deployment. The app logs every extension from duty_extensions and splits reason and duration separately — its volume is far higher (Jul 2026 total: 320 here vs 1,596 there), so the series are kept separate.",
    appHref: `${STATS}/operations`,
    appLabel: 'Operations — Beyond 12 hours',
  },
  'deployment.beyond_12_hours_duty.min_1_4_hrs': {
    agg: 'sum',
    source:
      "Minimal duty extensions (1–4 hours), per Deployment. App equivalent: 'Beyond 12 hours — up to 4 hours' on the Operations tab, from duty_extensions — a much larger tally because the app logs every extension.",
    appHref: `${STATS}/operations`,
    appLabel: 'Operations — Beyond 12 hours',
  },
  'deployment.beyond_12_hours_duty.client_request': {
    agg: 'sum',
    source:
      "Extensions the client requested, per Deployment. The app's client-request split is a proxy (guard free-text reasons, split on whether relief arrived) and mixes with the duration split above — the sheet's three rows blend duration and reason in one list, which the app deliberately keeps as two separate splits.",
    appHref: `${STATS}/operations`,
    appLabel: 'Operations — Beyond 12 hours',
  },
  'deployment.beyond_12_hours_duty.total': {
    agg: 'sum',
    emphasis: true,
    source:
      "Sum of the three extension rows, as the sheet printed it. App equivalent: 'Beyond 12 hours' total on the Daily Report — Jul 2026 is 320 here vs 1,596 there because the app logs every extension event.",
    appHref: `${STATS}/summary`,
    appLabel: 'Daily Report — Beyond 12 hours',
  },
  'deployment.idof.increase': { agg: 'sum', source: IDOF, appHref: '/dashboard/admin/clients/idof', appLabel: 'Clients — IDOF ledger' },
  'deployment.idof.decrease': { agg: 'sum', source: IDOF, appHref: '/dashboard/admin/clients/idof', appLabel: 'Clients — IDOF ledger' },
  'deployment.idof.total': {
    agg: 'sum',
    emphasis: true,
    source: 'Increase minus decrease, as the sheet printed it (negative = net authorized-headcount loss).',
  },
  'deployment.demand.4_1': { agg: 'avg', source: DEMAND, appHref: `${STATS}/summary`, appLabel: 'Daily Report — Lacking relievers' },
  'deployment.demand.6_1': { agg: 'avg', source: DEMAND, appHref: `${STATS}/summary`, appLabel: 'Daily Report — Lacking relievers' },
  'deployment.net_movement.deployed_new_reapply': { agg: 'sum', source: NET_MOVEMENT, appHref: `${STATS}/movements`, appLabel: 'Movements tab' },
  'deployment.net_movement.back_to_duty': { agg: 'sum', source: NET_MOVEMENT, appHref: `${STATS}/movements`, appLabel: 'Movements tab' },
  'deployment.net_movement.temp_perm_out': { agg: 'sum', source: NET_MOVEMENT, appHref: `${STATS}/movements`, appLabel: 'Movements tab' },
  'deployment.net_movement.idof_total': {
    agg: 'sum',
    source: `The IDOF net repeated inside the movement ledger with its sign flipped where it reduces headcount. ${NET_MOVEMENT}`,
  },
  'deployment.net_movement.total': {
    agg: 'sum',
    emphasis: true,
    source:
      "The ledger's bottom line: deployed + back to duty − temporary/permanent out − the IDOF net (the sheet's own arithmetic — verified to reproduce every printed 2026 total). The app derives it from the same four lines above, IDOF term included.",
    appHref: `${STATS}/summary`,
    appLabel: 'Daily Report — Net movement',
    coverageKeys: ['movement_in', 'movement_out'],
  },
  'deployment.backout': {
    agg: 'sum',
    source:
      "Guards who backed out (no-show after acceptance), per Deployment; this sheet series stops in Apr 2026. App equivalent: 'Backouts' on the Daily Report, from status transitions into backout — that series continues live.",
    appHref: `${STATS}/summary`,
    appLabel: 'Daily Report — Backouts',
  },
  'deployment.expired_201.nbi': { agg: 'avg', source: EXPIRED_201, appHref: '/dashboard/admin/deployment/expiring-files', appLabel: '201 Files Audit' },
  'deployment.expired_201.police': { agg: 'avg', source: EXPIRED_201, appHref: '/dashboard/admin/deployment/expiring-files', appLabel: '201 Files Audit' },
  'deployment.expired_201.barangay': { agg: 'avg', source: EXPIRED_201, appHref: '/dashboard/admin/deployment/expiring-files', appLabel: '201 Files Audit' },
  'deployment.expired_201.neuro': { agg: 'avg', source: EXPIRED_201, appHref: '/dashboard/admin/deployment/expiring-files', appLabel: '201 Files Audit' },
  'deployment.expired_201.drugtest': { agg: 'avg', source: EXPIRED_201, appHref: '/dashboard/admin/deployment/expiring-files', appLabel: '201 Files Audit' },

  // ── Discipline ──
  'discipline.suspended': {
    agg: 'sum',
    emphasis: true,
    source:
      "Suspensions issued, per Discipline. App equivalent: 'Suspensions' on the Daily Report, from status transitions into suspended (duration buckets derived from each movement's start/end dates).",
    appHref: `${STATS}/summary`,
    appLabel: 'Daily Report — Suspensions',
  },
  'discipline.resigned.desirable': {
    agg: 'sum',
    source:
      "Resignations Discipline classed as desirable attrition. The app captures the same split from the 'Desirable?' checkbox on resignation movements — but only for movements filed from 18 Aug 2026; earlier app rows carry totals only, and monthly totals differ slightly from this sheet (Jan 2026: 54 total here vs 57 there).",
    appHref: `${STATS}/discipline`,
    appLabel: 'Discipline tab — Resigned',
  },
  'discipline.resigned.undesirable': {
    agg: 'sum',
    source:
      "Resignations Discipline classed as undesirable attrition. Same app note as the Desirable row: the checkbox split exists from 18 Aug 2026 onward.",
    appHref: `${STATS}/discipline`,
    appLabel: 'Discipline tab — Resigned',
  },
  'discipline.resigned.total': {
    agg: 'sum',
    emphasis: true,
    source:
      "Desirable + undesirable, as the sheet printed it. App equivalent: 'Resigned' on the Daily Report from status transitions — close but not equal (Jan 2026: 54 here vs 57 there; departments count on their own date basis).",
    appHref: `${STATS}/summary`,
    appLabel: 'Daily Report — Resigned',
  },
  'discipline.dismissed.may_re_apply': {
    agg: 'sum',
    source:
      "Dismissals where the guard may reapply, per Discipline. The app captures the same split from the 'May re-apply?' checkbox on dismissal movements — but only for movements filed from 24 Aug 2026; earlier app rows carry totals only.",
    appHref: `${STATS}/discipline`,
    appLabel: 'Discipline tab — Dismissed',
  },
  'discipline.dismissed.blacklisted': {
    agg: 'sum',
    source:
      'Dismissals with blacklisting, per Discipline. Same app note as the May Re-apply row: the checkbox split (unticked = blacklisted) exists from 24 Aug 2026 onward.',
    appHref: `${STATS}/discipline`,
    appLabel: 'Discipline tab — Dismissed',
  },
  'discipline.dismissed.total': {
    agg: 'sum',
    emphasis: true,
    source:
      "May-reapply + blacklisted, as the sheet printed it. App equivalent: 'Dismissed' on the Daily Report — the closest match of any row (Jan–Apr 2026: 56/18/18/24 here vs 55/18/18/25 there).",
    appHref: `${STATS}/summary`,
    appLabel: 'Daily Report — Dismissed',
  },
  'discipline.awol_permanent': {
    agg: 'sum',
    source:
      "Guards declared permanently AWOL (the 4th notice), per Discipline. App equivalent: 'AWOL — permanent (4th)' on the Daily Report, from awol_permanent status transitions.",
    appHref: `${STATS}/summary`,
    appLabel: 'Daily Report — AWOL permanent',
  },
  'discipline.grand_total_permanent_out': {
    agg: 'sum',
    emphasis: true,
    source:
      "Resigned + dismissed + AWOL permanent for the whole year — the sheet encodes this row ONLY in its year-total column (714 in 2024, 742 in 2025), so the monthly cells are genuinely empty. Matches the Daily Report's 'Total exits' definition (backouts deliberately excluded).",
    appHref: `${STATS}/summary`,
    appLabel: 'Daily Report — Total exits',
    coverageKeys: ['resigned', 'dismissed', 'awol_notice'],
  },
  'discipline.turnover_old_formula': {
    agg: 'avg',
    source: `${TURNOVER} This 'old formula' variant is dead since 2024 and deliberately not auto-filled.`,
  },
  'discipline.turnover_new_formula': {
    agg: 'avg',
    source:
      "Discipline's turnover percentage. The sheet does not document its formula and no exits-over-headcount candidate reproduces it exactly (~5-8% off), so from Mar 2026 the app fills with its own documented version: annualized year-to-date turnover — exits so far this year ÷ months elapsed × 12, over month-end active workforce. The comparison lens shows the drift where both exist.",
  },
  'discipline.labor': {
    agg: 'sum',
    source: 'Labor cases as tallied by Discipline — the sheet does not document the basis. Not tracked in the app.',
  },
  'discipline.desirable_gds_resigned_due_to_biometrics': {
    agg: 'sum',
    source:
      'Desirable guards whose resignation was attributed to the biometrics policy — tallied Feb–May 2024 only, during the biometrics rollout, then abandoned (its Diff cell is a broken #REF! formula). Not tracked in the app.',
  },

  // ── Accounting ──
  'accounting.gdheads_sold': {
    agg: 'avg',
    emphasis: true,
    source:
      "Billable guard headcount ('sold' to clients), per Accounting — a monthly level, so the year column averages it. Nearest app surface: the Manhour section (billed vs actual hours); no daily stats metric yet. The sheet marks this row 'Ongoing update'.",
    appHref: '/dashboard/admin/manhour',
    appLabel: 'Manhour section',
  },
  'accounting.nodar_in_days': {
    agg: 'avg',
    source:
      'Days of DAR paperwork backlog (No DAR), per Accounting — a monthly level, averaged in the year column. DARs live in the app (DAR dashboard), but this backlog measure is not computed there.',
    appHref: '/dashboard/admin/manhour/dar',
    appLabel: 'DAR dashboard',
  },
  'accounting.net_increase': {
    agg: 'sum',
    source: "Accounting's copy of the Deployment IDOF 'Increase' row above — same numbers, encoded through Sep 2024 only.",
  },
  'accounting.net_decrease': {
    agg: 'sum',
    source: "Accounting's copy of the Deployment IDOF 'Decrease' row above — same numbers, encoded through Sep 2024 only.",
  },
  'accounting.net_sales_manhours_gd_hds': {
    agg: 'sum',
    source:
      "Net manhour/guard-head sales movement — Accounting's copy of the IDOF net (increase minus decrease), encoded through Sep 2024 only.",
  },
  'accounting.termination': {
    agg: 'sum',
    source:
      'Client contract terminations, per Accounting (a handful of events across 2023–2024). Detachment status history in the app records terminations, but no monthly stats metric exists.',
  },

  // ── Operations ──
  'operations.losses': {
    agg: 'sum',
    source:
      'Loss incidents (property/inventory) per Operations, encoded sporadically 2023–2024. Nearest app data: Unusual Incident Reports; no stats metric yet.',
  },
  'operations.incidents': {
    agg: 'sum',
    source:
      'Incident count per Operations, encoded 2023–2024 only. Nearest app data: Unusual Incident Reports and critical incidents; no stats metric yet.',
  },

  // ── Management ──
  'management.lacking_reliever.4_1': { agg: 'avg', source: LACKING_RELIEVER_MGMT, appHref: `${STATS}/summary`, appLabel: 'Daily Report — Lacking relievers' },
  'management.lacking_reliever.6_1': { agg: 'avg', source: LACKING_RELIEVER_MGMT, appHref: `${STATS}/summary`, appLabel: 'Daily Report — Lacking relievers' },
  'management.7th_day_duty.a_frequency': {
    agg: 'sum',
    source: `A = instances of duty on the 7th consecutive day. ${SEVENTH_DAY}`,
    appHref: `${STATS}/summary`,
    appLabel: 'Daily Report — Guards without a day off',
  },
  'management.7th_day_duty.b_gd_month': {
    agg: 'sum',
    source: `B = guard-months carrying 7th-day duty. ${SEVENTH_DAY}`,
  },
  'management.7th_day_duty.c_gds': {
    agg: 'avg',
    source: `C = distinct guards affected each month (averaged in the year column — summing would double-count guards). ${SEVENTH_DAY}`,
  },
  'management.7th_day_duty.30_cost': {
    agg: 'sum',
    source: `The 30% rest-day premium cost of that duty, in pesos. ${SEVENTH_DAY}`,
  },
}

/** Fallback for a row a future re-import adds before the registry catches up —
 *  the page must render it rather than break, but say out loud that it is
 *  undocumented. */
export const UNDOCUMENTED_META: KpiRowMeta = {
  agg: 'sum',
  source:
    'New sheet row — not yet documented. Re-run the registry pass in lib/deployment-stats/kpi-rows.ts to say where this number comes from.',
}

export function kpiRowMeta(key: string): KpiRowMeta {
  return KPI_ROW_META[key] ?? UNDOCUMENTED_META
}

/** Decimals a ≈ (weekly-import estimate) cell shows for this row: whole numbers
 *  for counts that are summed and for pesos; the one decimal every ≈ figure
 *  carries (design D8) for averages and percentages, which are never whole
 *  numbers to begin with. Exact cells ignore this — they format as before. */
export function kpiEstimatedDecimals(format: KpiSheetFormat, agg: KpiAgg): 0 | 1 {
  if (format === 'peso') return 0
  return format === 'count' && agg === 'sum' ? 0 : 1
}

// ── App-data readiness — the automation roadmap ─────────────────────────────
//
// The end state the owner wants is every KPI row filled by the app, no sheet
// encoding at all. This map classifies each row by how close it is, and the
// tab renders it as a per-row badge so the remaining gap is countable at a
// glance. Keep it honest: 'auto' means the daily statistics table already
// computes this row (or its stated near-equivalent — the source text carries
// any change-of-basis caveat), not merely that something similar exists.

export type KpiAppData = 'auto' | 'manual_entry' | 'records_only' | 'none'

export const APP_DATA_META: Record<KpiAppData, { label: string; desc: string }> = {
  auto: {
    label: 'App-computed',
    desc: 'The app already computes this daily (or the near-equivalent named in the source note) — a monthly rollup could fill this row automatically today.',
  },
  manual_entry: {
    label: 'Manual entry',
    desc: 'A hand-typed series exists on the Manual Entry tab — the data lives in the app, but somebody still types it.',
  },
  records_only: {
    label: 'App has records',
    desc: 'The underlying records exist in the app, but no metric rolls them up yet — automating this row is a build task, not a data-collection task.',
  },
  none: {
    label: 'Not in app',
    desc: 'Nothing in the app records this today — automating it needs a new capture surface first.',
  },
}

export const KPI_APP_DATA: Record<string, KpiAppData> = {
  // HR
  'hr.forwarded_to_predepo': 'manual_entry',
  'hr.1st_p_o': 'records_only',
  'hr.active_guards': 'auto',
  'hr.lack_pre_orientation.1st_day': 'none',
  'hr.lack_pre_orientation': 'none',
  'hr.lack_pre_orientation_2': 'none',
  'hr.lack_pre_orientation.2nd_day': 'none',
  'hr.lack_pre_orientation.beyond_control': 'none',
  'hr.lack_pre_orientation_3': 'none',
  'hr.supv_trg_variance': 'none',
  'hr.supv_trg_variance_2': 'none',
  'hr.applied.total_gds': 'manual_entry',
  'hr.applied.passing_ratio': 'manual_entry',
  // Deployment
  'deployment.unmanned_post.12_hours': 'auto',
  'deployment.unmanned_post.partial': 'auto',
  'deployment.unmanned_post.total': 'auto',
  'deployment.beyond_12_hours_duty.hazard_5_12_hrs': 'auto',
  'deployment.beyond_12_hours_duty.min_1_4_hrs': 'auto',
  'deployment.beyond_12_hours_duty.client_request': 'auto',
  'deployment.beyond_12_hours_duty.total': 'auto',
  'deployment.idof.increase': 'auto',
  'deployment.idof.decrease': 'auto',
  'deployment.idof.total': 'auto',
  'deployment.demand.4_1': 'auto',
  'deployment.demand.6_1': 'auto',
  'deployment.net_movement.deployed_new_reapply': 'auto',
  'deployment.net_movement.back_to_duty': 'auto',
  'deployment.net_movement.temp_perm_out': 'auto',
  'deployment.net_movement.idof_total': 'auto',
  'deployment.net_movement.total': 'auto',
  'deployment.backout': 'auto',
  'deployment.expired_201.nbi': 'auto',
  'deployment.expired_201.police': 'auto',
  'deployment.expired_201.barangay': 'auto',
  'deployment.expired_201.neuro': 'auto',
  'deployment.expired_201.drugtest': 'auto',
  // Discipline
  'discipline.suspended': 'auto',
  'discipline.resigned.desirable': 'auto',
  'discipline.resigned.undesirable': 'auto',
  'discipline.resigned.total': 'auto',
  'discipline.dismissed.may_re_apply': 'auto',
  'discipline.dismissed.blacklisted': 'auto',
  'discipline.dismissed.total': 'auto',
  'discipline.awol_permanent': 'auto',
  'discipline.grand_total_permanent_out': 'auto',
  'discipline.turnover_old_formula': 'records_only',
  'discipline.turnover_new_formula': 'auto',
  'discipline.labor': 'none',
  'discipline.desirable_gds_resigned_due_to_biometrics': 'none',
  // Accounting
  'accounting.gdheads_sold': 'records_only',
  'accounting.nodar_in_days': 'records_only',
  'accounting.net_increase': 'records_only',
  'accounting.net_decrease': 'records_only',
  'accounting.net_sales_manhours_gd_hds': 'records_only',
  'accounting.termination': 'records_only',
  // Operations
  'operations.losses': 'records_only',
  'operations.incidents': 'records_only',
  // Management
  'management.lacking_reliever.4_1': 'auto',
  'management.lacking_reliever.6_1': 'auto',
  'management.7th_day_duty.a_frequency': 'records_only',
  'management.7th_day_duty.b_gd_month': 'records_only',
  'management.7th_day_duty.c_gds': 'records_only',
  'management.7th_day_duty.30_cost': 'records_only',
}

/** 'none' for an unclassified new row is deliberately NOT claimed — the row
 *  is already flagged undocumented; this just keeps the badge honest-ish
 *  until the registry pass runs. */
export function kpiAppData(key: string): KpiAppData {
  return KPI_APP_DATA[key] ?? 'none'
}
