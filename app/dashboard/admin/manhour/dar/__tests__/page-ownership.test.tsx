import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render } from '@testing-library/react'

// The DAR dashboard renders the per-row "Hours: …" tag, which needs the ownership lookup that
// listDarRows only performs when asked (`includeOwnership`, opt-in so other callers skip the RPC).
const { listDarRows, exportMenu, clientProps } = vi.hoisted(() => ({
  listDarRows: vi.fn(async (): Promise<unknown[]> => []),
  exportMenu: vi.fn(),
  clientProps: vi.fn(),
}))

vi.mock('@/lib/auth', () => ({ requireAdmin: vi.fn(async () => ({ userId: 'u1' })) }))
vi.mock('@/lib/admin-rbac/access', () => ({ getAdminAccess: vi.fn(async () => ({})), canEditSection: () => true, canViewSection: () => true }))
vi.mock('@/lib/dar/list-dar-rows', () => ({ listDarRows }))
vi.mock('@/lib/dar/claim-clashes', () => ({ loadOpenClaimClashes: vi.fn(async () => ({ clashes: [], failed: false })), loadClashDayEntries: vi.fn(async () => ({ entries: {}, failed: false })) }))
vi.mock('@/lib/dar/closed-cell-holds', () => ({ loadClosedCellHolds: vi.fn(async () => ({ holds: [], failed: false })) }))
vi.mock('@/lib/dar/source-conflict-history', async (orig) => ({ ...(await orig<object>()), loadSourceConflictHistory: vi.fn(async () => ({ rows: [], total: 0, failed: false })) }))
vi.mock('../DarOfficeQueue', () => ({ DarOfficeQueue: () => null }))
vi.mock('@/components/dashboard/ListExportMenu', () => ({ ListExportMenu: (p: unknown) => { exportMenu(p); return null } }))
vi.mock('../DarDashboardClient', () => ({ DarDashboardClient: (p: unknown) => { clientProps(p); return null } }))
vi.mock('@/lib/datetime/request-now', () => ({ getRequestTodayPHT: () => '2026-10-09' }))

import Page from '../page'

const renderPage = async (sp: Record<string, string>) => { render(await Page({ searchParams: Promise.resolve(sp) })) }

afterEach(cleanup)
beforeEach(() => { listDarRows.mockClear(); exportMenu.mockClear(); clientProps.mockClear() })

describe('DAR dashboard page', () => {
  it('asks listDarRows for the hours-ownership lookup', async () => {
    await Page({ searchParams: Promise.resolve({}) })
    expect(listDarRows).toHaveBeenCalledTimes(1)
    expect((listDarRows.mock.calls[0] as unknown[])[0]).toMatchObject({ includeOwnership: true, date: '2026-10-09' })
  })

  it('asks listDarRows for the days-without numbers', async () => {
    await renderPage({})
    expect((listDarRows.mock.calls[0] as unknown[])[0]).toMatchObject({ withDaysWithout: true })
  })

  describe('Days without DAR export + the without param', () => {
    const mk = (name: string, over: Record<string, unknown>) => ({
      detachment_id: name, detachment_name: name, client_label: null, batch_number: null, payroll_period: null,
      dmc_deadline_label: '—', payroll_release_label: '—', dar_status: 'draft', submitted_at: null, submitted_by_name: null,
      days_without: null, days_without_state: 'not_counted', never_filed: false, ...over,
    })
    const rows = [
      mk('Red', { days_without: 4, days_without_state: 'counted' }),
      mk('Two', { days_without: 2, days_without_state: 'counted' }),
      mk('Sub', {}),
      mk('Legacy', { days_without_state: 'counted', never_filed: true }),
      mk('Bad', { days_without_state: 'unavailable' }),
    ]
    const csv = () => (exportMenu.mock.calls[0][0] as { csv: { rows: Record<string, unknown>[]; columns: { label: string; field: string }[] } }).csv

    it('adds the number column (blank when none) and the status column', async () => {
      listDarRows.mockResolvedValueOnce(rows)
      await renderPage({})
      const { rows: out, columns } = csv()
      expect(columns.slice(-2).map(c => c.label)).toEqual(['Days without DAR', 'Days without DAR (status)'])
      const f = columns.slice(-2).map(c => c.field)
      const cell = (name: string) => f.map(k => out.find(r => r.detachment === name)![k])
      expect(cell('Red')).toEqual([4, '4 days'])
      expect(cell('Two')).toEqual([2, '2 days'])
      expect(cell('Sub')).toEqual(['', '—'])
      expect(cell('Legacy')).toEqual(['', 'never filed'])
      expect(cell('Bad')).toEqual(['', '?'])
      expect(clientProps.mock.calls[0][0]).toMatchObject({ withoutMin: null })
      expect(out).toHaveLength(5)
    })

    it('without=3 filters the export to qualifying sites and passes withoutMin to the client', async () => {
      listDarRows.mockResolvedValueOnce(rows)
      await renderPage({ without: '3' })
      expect(csv().rows.map(r => r.detachment)).toEqual(['Red'])
      expect(clientProps.mock.calls[0][0]).toMatchObject({ withoutMin: 3 })
      expect((clientProps.mock.calls[0][0] as { rows: unknown[] }).rows).toHaveLength(5)
    })

    it.each(['2', '4', '', 'abc'])('without=%j is ignored', async (v) => {
      listDarRows.mockResolvedValueOnce(rows)
      await renderPage({ without: v })
      expect(clientProps.mock.calls[0][0]).toMatchObject({ withoutMin: null })
      expect(csv().rows).toHaveLength(5)
    })
  })
})
