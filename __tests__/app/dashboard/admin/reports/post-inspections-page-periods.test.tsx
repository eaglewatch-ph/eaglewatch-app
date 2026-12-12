// @vitest-environment jsdom
// Post Inspections admin page: a FAILED payroll-periods read must not silently fall back to the calendar half-month.
// The fallback range is for a SUCCESSFUL read that finds no current period.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, cleanup } from '@testing-library/react'
import type { ReactNode } from 'react'

vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: { href: string; children: ReactNode }) => <a href={href} {...rest}>{children}</a>,
}))
vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn(async () => ({})) }))
vi.mock('@/lib/admin-rbac/access', () => ({ getAdminAccess: vi.fn(async () => ({})), canEditSection: () => true }))
const NOW_MS = Date.parse('2026-10-12T10:00:00+08:00')
vi.mock('@/lib/datetime/request-now', () => ({ getRequestTodayPHT: () => '2026-10-12', getRequestNow: () => NOW_MS }))

const readSaPeriods = vi.fn()
vi.mock('@/lib/sa-payroll/periods', async (orig) => ({ ...(await orig<typeof import('@/lib/sa-payroll/periods')>()), readSaPeriods: (...a: unknown[]) => readSaPeriods(...a) }))
const loadInspectionConfigsIndex = vi.fn()
vi.mock('@/lib/post-inspections/load-settings', () => ({ loadInspectionConfigsIndex: (...a: unknown[]) => loadInspectionConfigsIndex(...a) }))
const loadComplianceDashboard = vi.fn()
const loadDetachmentCardSummaries = vi.fn()
vi.mock('@/lib/post-inspections/load-compliance', () => ({
  loadComplianceDashboard: (...a: unknown[]) => loadComplianceDashboard(...a),
  loadDetachmentCardSummaries: (...a: unknown[]) => loadDetachmentCardSummaries(...a),
}))
const loadFindings = vi.fn()
vi.mock('@/lib/post-inspections/load-findings', () => ({ loadFindings: (...a: unknown[]) => loadFindings(...a) }))
const loadRollup = vi.fn()
vi.mock('@/lib/post-inspections/load-rollup', () => ({ loadRollup: (...a: unknown[]) => loadRollup(...a) }))
// Client tabs are stubs that echo the range they were handed.
vi.mock('@/app/dashboard/admin/reports/post-inspections/compliance/ComplianceClient', () => ({
  default: (p: { range: unknown }) => <div data-testid="compliance">{JSON.stringify(p.range)}</div>,
}))
vi.mock('@/app/dashboard/admin/reports/post-inspections/findings/FindingsClient', () => ({
  default: (p: { period: unknown }) => <div data-testid="findings">{JSON.stringify(p.period)}</div>,
}))
vi.mock('@/app/dashboard/admin/reports/post-inspections/DetachmentsTab', () => ({ default: () => <div data-testid="detachments" /> }))
vi.mock('@/app/dashboard/admin/reports/post-inspections/guide/GuideTab', () => ({ default: () => null }))
vi.mock('@/app/dashboard/admin/reports/post-inspections/rollup/RollupClient', () => ({ RollupClient: () => <div data-testid="rollup" /> }))

import Page from '@/app/dashboard/admin/reports/post-inspections/page'

const MSG = "Couldn't load payroll periods — reload the page."
const CURRENT = { id: 'p-oct1', period_code: '2610-1', start_date: '2026-10-05', end_date: '2026-10-20' }
// CURRENT is deliberately NOT calendar-aligned, so its range differs from the half-month fallback (10-01 to 10-15).
const OLD = { id: 'p-aug2', period_code: '2608-2', start_date: '2026-08-16', end_date: '2026-08-31' }

beforeEach(() => {
  readSaPeriods.mockResolvedValue({ ok: true, periods: [CURRENT, OLD] })
  loadInspectionConfigsIndex.mockResolvedValue([
    { detachment: { id: 'det-1', name: 'Alpha' }, config: { enabled: true }, has_form: true },
  ])
  loadComplianceDashboard.mockResolvedValue({ dashboard: true })
  loadDetachmentCardSummaries.mockResolvedValue({})
  loadFindings.mockResolvedValue({ rows: [], total: 0 })
  loadRollup.mockResolvedValue({ clients: [], onDutyNoRounds: [], enabledSiteCount: 0 })
})
afterEach(() => { cleanup(); vi.clearAllMocks() })

const show = async (tab?: string) => render(await Page({ searchParams: Promise.resolve(tab ? { tab } : {}) }))
const unavailableAlert = () => screen.getByRole('alert')

describe('Post Inspections page - periods read failed', () => {
  beforeEach(() => { readSaPeriods.mockResolvedValue({ ok: false }) })

  it('Compliance: the red alert, and no dashboard is loaded on a made-up calendar range', async () => {
    await show()
    expect(unavailableAlert().textContent).toBe(MSG)
    expect(unavailableAlert().className).toContain('bg-red-50')
    expect(unavailableAlert().className).not.toContain('border-dashed')
    expect(screen.queryByTestId('compliance')).toBeNull()
    expect(loadComplianceDashboard).not.toHaveBeenCalled()
  })

  it('Findings: the red alert, and the findings are not loaded or backfilled against a made-up range', async () => {
    await show('findings')
    expect(unavailableAlert().textContent).toBe(MSG)
    expect(screen.queryByTestId('findings')).toBeNull()
    expect(loadFindings).not.toHaveBeenCalled()
  })

  it('By client: the red alert, no rollup on a made-up range', async () => {
    await show('rollup')
    expect(unavailableAlert().textContent).toBe(MSG)
    expect(loadRollup).not.toHaveBeenCalled()
  })

  it('Detachments: the settings list still renders (it needs no period), with the note and no period chips', async () => {
    await show('detachments')
    expect(unavailableAlert().textContent).toBe(MSG)
    expect(screen.getByTestId('detachments')).toBeTruthy()
    expect(loadDetachmentCardSummaries).not.toHaveBeenCalled()
  })
})

describe('Post Inspections page - periods read succeeded', () => {
  it('the current period drives the range', async () => {
    await show()
    expect(screen.queryByRole('alert')).toBeNull()
    expect(loadComplianceDashboard).toHaveBeenCalledWith('det-1', '2026-10-05', '2026-10-20')
    expect(screen.getByTestId('compliance').textContent).toBe(JSON.stringify({ start: '2026-10-05', end: '2026-10-20' }))
  })

  it('the request clock (not just the date) reaches the due-gate loaders', async () => {
    await show('rollup')
    expect(loadRollup).toHaveBeenCalledWith('2026-10-05', '2026-10-20', NOW_MS)
    cleanup()
    await show('detachments')
    expect(loadDetachmentCardSummaries).toHaveBeenCalledWith(['det-1'], '2026-10-05', '2026-10-20', NOW_MS)
  })

  it('no current period: the calendar half-month fallback is used on Compliance and Findings (a real "none")', async () => {
    readSaPeriods.mockResolvedValue({ ok: true, periods: [OLD] })
    await show()
    expect(screen.queryByRole('alert')).toBeNull()
    expect(loadComplianceDashboard).toHaveBeenCalledWith('det-1', '2026-10-01', '2026-10-15')
    cleanup()
    await show('findings')
    expect(screen.queryByRole('alert')).toBeNull()
    expect(screen.getByTestId('findings').textContent).toBe(JSON.stringify({ start: '2026-10-01', end: '2026-10-15' }))
  })

  it('a successful empty list also falls back (no periods configured is a real "none")', async () => {
    readSaPeriods.mockResolvedValue({ ok: true, periods: [] })
    await show('findings')
    expect(screen.queryByRole('alert')).toBeNull()
    expect(loadFindings).toHaveBeenCalled()
  })
})
