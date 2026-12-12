// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from 'vitest'

// Synthetic data only. The loaders are mocked; the helper's job is validation, wiring and naming.
const h = vi.hoisted(() => ({ loadStats: vi.fn(), loadImportState: vi.fn(), loadKpiAppFill: vi.fn() }))
vi.mock('./load', () => ({ loadStats: h.loadStats, loadImportState: h.loadImportState }))
vi.mock('./kpi-fill-load', () => ({ loadKpiAppFill: h.loadKpiAppFill }))

import { DEPARTMENT_SCOPES } from './weekly-digest'
import { buildMonthlyPdf, reportDepartmentOptions, resolveReportDept } from './monthly-pdf-build'

const base = { today: '2026-11-11', nowIso: '2026-11-11T02:30:00Z' }

beforeEach(() => {
  vi.clearAllMocks()
  h.loadStats.mockResolvedValue([])
  h.loadImportState.mockResolvedValue([])
  h.loadKpiAppFill.mockResolvedValue({ values: {}, mtd: {}, mtdMonth: '2026-11', lastElapsedMonth: '2026-10', awaitingMonths: {} })
})

describe('resolveReportDept', () => {
  it('accepts the DEPARTMENT_SCOPES keys and nothing-at-all, refuses the rest', () => {
    for (const key of Object.keys(DEPARTMENT_SCOPES)) expect(resolveReportDept(key)).toEqual({ key })
    for (const none of [null, undefined, '']) expect(resolveReportDept(none)).toEqual({ key: null })
    for (const bad of ['owner', 'HR', 'toString', '__proto__', 'hr ']) expect(resolveReportDept(bad)).toEqual({ error: 'invalid_dept' })
  })
})

describe('reportDepartmentOptions', () => {
  it('lists the five departments as "<label> KPIs", in the owner\'s order', () => {
    expect(reportDepartmentOptions()).toEqual([
      { value: 'deployment', label: 'Deployment KPIs' },
      { value: 'discipline', label: 'Discipline KPIs' },
      { value: 'hr', label: 'HR KPIs' },
      { value: 'accounting', label: 'Accounting KPIs' },
      { value: 'operations', label: 'Operations KPIs' },
    ])
  })
})

describe('buildMonthlyPdf', () => {
  it('refuses a bad month or department before any read', async () => {
    expect(await buildMonthlyPdf({ ...base, month: '2025-12', dept: null })).toEqual({ error: 'invalid_month' })
    expect(await buildMonthlyPdf({ ...base, month: '2026-10', dept: 'finance' })).toEqual({ error: 'invalid_dept' })
    expect(h.loadStats).not.toHaveBeenCalled()
  })

  it('whole report and one department: PDF bytes and filenames', async () => {
    const whole = await buildMonthlyPdf({ ...base, month: '2026-10', dept: null })
    const hr = await buildMonthlyPdf({ ...base, month: '2026-10', dept: 'hr' })
    if (!('ok' in whole) || !('ok' in hr)) throw new Error('expected PDFs')
    expect(whole.filename).toBe('deployment-statistics-2026-10.pdf')
    expect(hr.filename).toBe('deployment-statistics-2026-10-hr.pdf')
    expect(hr.buffer.subarray(0, 5).toString('latin1')).toBe('%PDF-')
  }, 60000)

  it('passes a caller-supplied client (a cron) to every loader', async () => {
    const sb = { tag: 'service' } as never
    await buildMonthlyPdf({ ...base, sb, month: '2026-10', dept: null })
    expect(h.loadStats).toHaveBeenCalledWith({ from: '2026-09-01', to: '2026-10-31' }, sb)
    expect(h.loadImportState).toHaveBeenCalledWith('2026-09-01', '2026-10-31', sb)
    expect(h.loadKpiAppFill).toHaveBeenCalledWith(sb, '2026-11-11', undefined)
  }, 60000)
})
