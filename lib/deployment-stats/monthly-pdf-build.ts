// lib/deployment-stats/monthly-pdf-build.ts
//
// The monthly report PDF, from a raw `month` / `dept` request to finished bytes: validate, load, model, render. ONE
// path for the statistics route, a later "email me this PDF" action and the first-Monday email attachment, so the
// paper cannot differ between them. It does no authorization: every caller gates first (the route:
// requireAdminSection('deployment') + isAdmin). `today` / `nowIso` come from the caller (the cron has no request).
import 'server-only'
import type { SupabaseClient } from '@supabase/supabase-js'
import { renderMonthlyReportPdf } from '@/lib/dashboard/export/pdf/DeploymentStatsMonthlyPdf'
import { loadKpiAppFill } from './kpi-fill-load'
import { KPI_SHEET_ROWS } from './kpi-sheet-data'
import { buildKpiTable } from './kpi-table'
import { loadImportState, loadStats } from './load'
import { buildMonthlyReport, resolveReportMonth } from './monthly-report'
import { DEPARTMENT_SCOPES } from './weekly-digest'

export type MonthlyPdfDept = keyof typeof DEPARTMENT_SCOPES

/** `dept` as typed in a URL: one of the department keys, or nothing (null / '' = the whole report). */
export function resolveReportDept(dept: string | null | undefined): { key: MonthlyPdfDept | null } | { error: 'invalid_dept' } {
  if (dept === null || dept === undefined || dept === '') return { key: null }
  return Object.hasOwn(DEPARTMENT_SCOPES, dept) ? { key: dept as MonthlyPdfDept } : { error: 'invalid_dept' }
}

/** The scope <select>'s department options (the button's `departments` prop), in the order the owner reads them. */
export function reportDepartmentOptions(): Array<{ value: MonthlyPdfDept; label: string }> {
  const order: MonthlyPdfDept[] = ['deployment', 'discipline', 'hr', 'accounting', 'operations']
  return order.map((value) => ({ value, label: `${DEPARTMENT_SCOPES[value]} KPIs` }))
}

export type MonthlyPdfResult =
  | { ok: true; buffer: Buffer; filename: string }
  | { error: 'invalid_month' | 'invalid_dept' }

export async function buildMonthlyPdf(input: {
  /** A service-role client for a cron; omitted = the request's own (cookie) client. */
  sb?: SupabaseClient
  /** Raw `YYYY-MM`; null = the last complete month. */
  month: string | null
  /** A DEPARTMENT_SCOPES key; null / '' = the whole report. */
  dept: string | null
  /** PHT today (decides the month-to-date preview). */
  today: string
  nowIso: string
}): Promise<MonthlyPdfResult> {
  const { sb, today, nowIso } = input
  const month = resolveReportMonth(input.month, today)
  if ('error' in month) return { error: 'invalid_month' }
  const dept = resolveReportDept(input.dept)
  if ('error' in dept) return { error: 'invalid_dept' }

  const statsArgs = { from: month.prevFrom, to: month.to }
  const [rows, importState, fill] = await Promise.all([
    sb ? loadStats(statsArgs, sb) : loadStats(statsArgs),
    sb ? loadImportState(month.prevFrom, month.to, sb) : loadImportState(month.prevFrom, month.to),
    // A month-to-date report ends yesterday, so its KPI column must too (today's rows are partial). `today` itself stays
    // today: it decides which month is the preview.
    loadKpiAppFill(sb, today, month.monthToDate ? month.to : undefined),
  ])
  if (fill.partial) console.error('[deployment-stats] monthly pdf: expired-documents history unavailable, Expired 201 rows are blank')

  const model = buildMonthlyReport({
    month,
    nowIso,
    rows,
    importState,
    kpiTable: buildKpiTable(KPI_SHEET_ROWS, fill, { throughYear: Number(month.month.slice(0, 4)) }),
    department: dept.key === null ? null : DEPARTMENT_SCOPES[dept.key],
  })
  const buffer = await renderMonthlyReportPdf(model)
  return { ok: true, buffer, filename: `deployment-statistics-${month.month}${dept.key === null ? '' : `-${dept.key}`}.pdf` }
}
