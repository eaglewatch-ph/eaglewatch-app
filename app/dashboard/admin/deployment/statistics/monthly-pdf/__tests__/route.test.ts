// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from 'vitest'

// Synthetic data only. The loaders are mocked: the route's own job is the gate, the month check, the headers and the wiring.
const h = vi.hoisted(() => ({
  requireAdminSection: vi.fn(),
  loadStats: vi.fn(),
  loadImportState: vi.fn(),
  loadKpiAppFill: vi.fn(),
}))

vi.mock('@/lib/admin-rbac/require', () => ({ requireAdminSection: h.requireAdminSection }))
vi.mock('@/lib/datetime/request-now', () => ({
  getRequestNow: () => Date.parse('2026-11-11T02:30:00Z'),
  getRequestTodayPHT: () => '2026-11-11',
}))
vi.mock('@/lib/deployment-stats/load', () => ({ loadStats: h.loadStats, loadImportState: h.loadImportState }))
vi.mock('@/lib/deployment-stats/kpi-fill-load', () => ({ loadKpiAppFill: h.loadKpiAppFill }))

import { GET } from '../route'

const call = (qs = '') => GET(new Request(`http://localhost/dashboard/admin/deployment/statistics/monthly-pdf${qs}`))

beforeEach(() => {
  vi.clearAllMocks()
  vi.spyOn(console, 'error').mockImplementation(() => {})
  h.loadStats.mockResolvedValue([])
  h.loadImportState.mockResolvedValue([])
  h.loadKpiAppFill.mockResolvedValue({ values: {}, mtd: {}, mtdMonth: '2026-11', lastElapsedMonth: '2026-10', awaitingMonths: {} })
})

describe('GET monthly-pdf', () => {
  it('403 for a classified non-admin, before any read', async () => {
    h.requireAdminSection.mockResolvedValue({ isAdmin: false })
    const res = await call('?month=2026-10')
    expect(h.requireAdminSection).toHaveBeenCalledWith('deployment')
    expect(res.status).toBe(403)
    expect(h.loadStats).not.toHaveBeenCalled()
    expect(h.loadImportState).not.toHaveBeenCalled()
    expect(h.loadKpiAppFill).not.toHaveBeenCalled()
  })

  it.each(['2025-12', '2026-12', 'x', '2026-13'])('400 with the fixed text for month=%s, before any read', async (m) => {
    h.requireAdminSection.mockResolvedValue({ isAdmin: true })
    const res = await call(`?month=${m}`)
    expect(res.status).toBe(400)
    expect(await res.text()).toBe('Choose a month from January 2026 to this month.')
    expect(h.loadStats).not.toHaveBeenCalled()
  })

  it.each(['finance', 'HR', 'owner', 'constructor', '__proto__'])('400 with the fixed text for dept=%s, before any read', async (d) => {
    h.requireAdminSection.mockResolvedValue({ isAdmin: true })
    const res = await call(`?month=2026-10&dept=${d}`)
    expect(res.status).toBe(400)
    expect(await res.text()).toBe('Choose a department from the list.')
    expect(h.loadStats).not.toHaveBeenCalled()
  })

  it('200 for dept=hr: one department PDF with its own filename', async () => {
    h.requireAdminSection.mockResolvedValue({ isAdmin: true })
    const res = await call('?month=2026-10&dept=hr')
    expect(res.status).toBe(200)
    expect(res.headers.get('Content-Disposition')).toBe('attachment; filename="deployment-statistics-2026-10-hr.pdf"')
    expect(Buffer.from(await res.arrayBuffer()).subarray(0, 5).toString('latin1')).toBe('%PDF-')
  }, 60000)

  it('an empty dept is the whole report', async () => {
    h.requireAdminSection.mockResolvedValue({ isAdmin: true })
    const res = await call('?month=2026-10&dept=')
    expect(res.status).toBe(200)
    expect(res.headers.get('Content-Disposition')).toBe('attachment; filename="deployment-statistics-2026-10.pdf"')
  }, 60000)

  it('200 for an admin: a PDF attachment, never cached', async () => {
    h.requireAdminSection.mockResolvedValue({ isAdmin: true })
    const res = await call('?month=2026-10')
    expect(res.status).toBe(200)
    expect(res.headers.get('Content-Type')).toBe('application/pdf')
    expect(res.headers.get('Content-Disposition')).toBe('attachment; filename="deployment-statistics-2026-10.pdf"')
    expect(res.headers.get('Cache-Control')).toBe('private, no-store')
    const bytes = Buffer.from(await res.arrayBuffer())
    expect(bytes.subarray(0, 5).toString('latin1')).toBe('%PDF-')
    // the month and the month before it, with no metric filter
    expect(h.loadStats).toHaveBeenCalledWith({ from: '2026-09-01', to: '2026-10-31' })
    expect(h.loadImportState).toHaveBeenCalledWith('2026-09-01', '2026-10-31')
    // a finished month reads the KPI fill as of today: no cutoff
    expect(h.loadKpiAppFill).toHaveBeenCalledWith(undefined, '2026-11-11', undefined)
  }, 60000)

  it('a month-to-date report bounds the KPI fill to its own cutoff (yesterday) without changing `today`', async () => {
    h.requireAdminSection.mockResolvedValue({ isAdmin: true })
    const res = await call('?month=2026-11')
    expect(res.status).toBe(200)
    expect(h.loadKpiAppFill).toHaveBeenCalledWith(undefined, '2026-11-11', '2026-11-10')
  }, 60000)

  it('no month = the last complete month', async () => {
    h.requireAdminSection.mockResolvedValue({ isAdmin: true })
    const res = await call()
    expect(res.status).toBe(200)
    expect(res.headers.get('Content-Disposition')).toContain('deployment-statistics-2026-10.pdf')
  }, 60000)

  it('logs a constant message when the KPI fill is partial, and still serves the PDF', async () => {
    h.requireAdminSection.mockResolvedValue({ isAdmin: true })
    h.loadKpiAppFill.mockResolvedValue({ values: {}, mtd: {}, mtdMonth: '2026-11', lastElapsedMonth: '2026-10', awaitingMonths: {}, partial: true })
    const res = await call('?month=2026-10')
    expect(res.status).toBe(200)
    expect(console.error).toHaveBeenCalledWith('[deployment-stats] monthly pdf: expired-documents history unavailable, Expired 201 rows are blank')
  }, 60000)

  it('a failing read answers with the friendly PDF error page, not a raw 500', async () => {
    h.requireAdminSection.mockResolvedValue({ isAdmin: true })
    h.loadStats.mockRejectedValue(new Error('boom'))
    const res = await call('?month=2026-10')
    expect(res.status).toBe(500)
    expect(res.headers.get('Content-Type')).toContain('text/html')
    expect(await res.text()).not.toContain('boom')
  })
})
