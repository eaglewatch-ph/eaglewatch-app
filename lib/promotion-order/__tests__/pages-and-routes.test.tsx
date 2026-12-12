import { describe, it, expect, vi, beforeEach } from 'vitest'

// Pages and PDF routes over a mocked request-cached loader: failure -> failed state / 503, empty -> 422, ?date= range check,
// and the shared title/filename.
const loadCached = vi.hoisted(() => vi.fn())
const loadEmployee = vi.hoisted(() => vi.fn())
const renderToBuffer = vi.hoisted(() => vi.fn(async () => Buffer.from('%PDF')))
const exportGate = vi.hoisted(() => vi.fn(async (): Promise<Response | null> => null))
const notFound = vi.hoisted(() => vi.fn(() => { throw new Error('NEXT_NOT_FOUND') }))

vi.mock('next/navigation', () => ({ notFound }))
vi.mock('@/lib/auth', () => ({ requireAdmin: vi.fn(async () => {}) }))
vi.mock('@/lib/export-auth', () => ({ requireAdminExportAccess: exportGate }))
vi.mock('@/lib/admin-rbac/access', () => ({ getAdminAccess: async () => ({}), canViewSection: () => true, canEditSection: () => true }))
vi.mock('@react-pdf/renderer', () => ({ renderToBuffer }))
vi.mock('@/lib/promotion-order/PromotionOrderPdf', () => ({ default: () => null }))
vi.mock('@/lib/promotion-order/PromotionOrderPreview', () => ({
  default: () => null,
  PromotionOrderLoadFailed: () => null,
}))
vi.mock('@/lib/promotion-order/siblings', () => ({ getDcSiblingDetachments: async () => ({ dcName: null, siblings: [] }) }))
vi.mock('@/lib/page-titles', () => ({ employeeNameForTitle: async () => 'Cruz, Juan' }))
vi.mock('@/components/nav/breadcrumbs/BreadcrumbContext', () => ({ BreadcrumbName: () => null }))
vi.mock('@/lib/datetime/request-now', () => ({ getRequestTodayPHT: () => '2026-11-06' }))
vi.mock('@/lib/promotion-order/request', async (orig) => ({
  ...(await orig<typeof import('@/lib/promotion-order/request')>()),
  loadPromotionOrderCached: loadCached,
  loadEmployeePromotionOrderCached: loadEmployee,
}))

import type { PromotionOrderData } from '@/lib/promotion-order/format-pure'
import { PromotionOrderLoadFailed } from '@/lib/promotion-order/PromotionOrderPreview'
import DetPage, { generateMetadata as detMeta } from '@/app/dashboard/admin/clients/detachments/[id]/promotion-order/page'
import EmpPage, { generateMetadata as empMeta } from '@/app/dashboard/admin/human-resources/employees/[id]/promotion-order/page'
import { GET as detGet } from '@/app/dashboard/admin/clients/detachments/[id]/promotion-order/download/route'
import { GET as empGet } from '@/app/dashboard/admin/human-resources/employees/[id]/promotion-order/download/route'

const DET = '11111111-1111-4111-8111-111111111111'
const SIB = '22222222-2222-4222-8222-222222222222'
const ROW = { employee_id: 'e1', name: 'Cruz, Juan', label: 'DC', allowance_raw: null, start_date: null }
const data = (over: Partial<PromotionOrderData> = {}): PromotionOrderData => ({
  detachmentName: 'Site A', siteNames: ['Site A'], location: 'X', date: 'November 6, 2026', dateRaw: null, asOfDate: '2026-11-06',
  rows: [ROW], permanentOutCount: 0, signatories: [], referenceNumber: 'PO', generatedAt: 'now', ...over,
})
const ok = (over?: Partial<PromotionOrderData>) => ({ kind: 'ok' as const, data: data(over) })
const failed = { kind: 'failed' as const }
const params = (id: string) => ({ params: Promise.resolve({ id }) })
const req = (path: string) => new Request(`https://x.test${path}`)

beforeEach(() => {
  vi.clearAllMocks()
  loadCached.mockResolvedValue(ok())
  loadEmployee.mockResolvedValue(ok())
  exportGate.mockResolvedValue(null)
})

describe('detachment page', () => {
  it('ignores a ?date= with a partial / out-of-range year, and passes a valid one through', async () => {
    for (const date of ['0002-08-16', '0020-08-16', '1999-01-01', '2101-01-01']) {
      await DetPage({ ...params(DET), searchParams: Promise.resolve({ date }) })
      expect(loadCached).toHaveBeenLastCalledWith(DET, null, true)
    }
    await DetPage({ ...params(DET), searchParams: Promise.resolve({ date: '2026-08-16' }) })
    expect(loadCached).toHaveBeenLastCalledWith(DET, '2026-08-16', true)
  })
  it('renders the load-failed state (no sheet) when the load failed', async () => {
    loadCached.mockResolvedValue(failed)
    const el = await DetPage({ ...params(DET), searchParams: Promise.resolve({}) })
    expect((el as { type: unknown }).type).toBe(PromotionOrderLoadFailed)
  })
  it('404s a missing detachment', async () => {
    loadCached.mockResolvedValue({ kind: 'not-found', reason: 'detachment' })
    await expect(DetPage({ ...params(DET), searchParams: Promise.resolve({}) })).rejects.toThrow('NEXT_NOT_FOUND')
  })
  it('titles the tab like the PDF filename, capping a cluster, and loads through the shared cached loader', async () => {
    loadCached.mockResolvedValue(ok({ siteNames: ['A', 'B', 'C', 'D'], asOfDate: '2026-08-16' }))
    const meta = await detMeta({ ...params(DET), searchParams: Promise.resolve({ dets: `${DET},${SIB}`, date: '2026-08-16' }) })
    expect(meta).toEqual({ title: 'Promotion Order – A / B +2 more – 2026-08-16' })
    expect(loadCached).toHaveBeenCalledWith(`${DET},${SIB}`, '2026-08-16', false)
  })
  it('falls back to a plain title when the order cannot be loaded', async () => {
    loadCached.mockResolvedValue(failed)
    expect(await detMeta({ ...params(DET), searchParams: Promise.resolve({}) })).toEqual({ title: 'Promotion Order' })
  })
})

describe('detachment PDF route', () => {
  it('503 plain text when the load failed, no PDF rendered', async () => {
    loadCached.mockResolvedValue(failed)
    const res = await detGet(req(`/d?x=1`), params(DET))
    expect(res.status).toBe(503)
    expect(res.headers.get('content-type')).toContain('text/plain')
    expect(await res.text()).toBe("Couldn't load this promotion order — refresh to try again.")
    expect(renderToBuffer).not.toHaveBeenCalled()
  })
  it('422 plain text for an empty order, with the reason', async () => {
    loadCached.mockResolvedValue(ok({ rows: [], permanentOutCount: 0 }))
    let res = await detGet(req('/d'), params(DET))
    expect(res.status).toBe(422)
    expect(await res.text()).toBe('No one is assigned to this site yet.')
    loadCached.mockResolvedValue(ok({ rows: [], permanentOutCount: 2 }))
    res = await detGet(req('/d'), params(DET))
    expect(res.status).toBe(422)
    expect(await res.text()).toBe('Everyone assigned here is marked permanently out.')
    expect(renderToBuffer).not.toHaveBeenCalled()
  })
  it('serves the PDF with the shared filename, and ignores an out-of-range ?date=', async () => {
    const res = await detGet(req('/d?date=0002-01-01'), params(DET))
    expect(res.status).toBe(200)
    expect(res.headers.get('content-disposition')).toBe('inline; filename="Promotion Order - Site A - 2026-11-06.pdf"')
    expect(loadCached).toHaveBeenCalledWith(DET, null, true)
  })
})

describe('employee page and PDF route', () => {
  // Failure caught: a route handler skips the HR section layout gate, so an admin whose classification is cut off from
  // Human Resources could open a supervisor's promotion order PDF by URL.
  it('refuses a caller the HR section gate denies, before any load or render', async () => {
    exportGate.mockResolvedValue(new Response('Forbidden', { status: 403 }))
    const res = await empGet(req('/d'), params('e1'))
    expect(res.status).toBe(403)
    expect(exportGate).toHaveBeenCalledWith('human-resources')
    expect(loadEmployee).not.toHaveBeenCalled()
    expect(renderToBuffer).not.toHaveBeenCalled()
  })
  it('serves the PDF to a caller the HR section gate admits', async () => {
    const res = await empGet(req('/d'), params('e1'))
    expect(res.status).toBe(200)
    expect(exportGate).toHaveBeenCalledWith('human-resources')
  })
  it('load failure -> failed state on the page, 503 on the route', async () => {
    loadEmployee.mockResolvedValue(failed)
    const el = await EmpPage({ ...params('e1'), searchParams: Promise.resolve({}) })
    expect((el as { type: unknown }).type).toBe(PromotionOrderLoadFailed)
    const res = await empGet(req('/d'), params('e1'))
    expect(res.status).toBe(503)
    expect(res.headers.get('content-type')).toContain('text/plain')
  })
  it('empty order -> 422 from the route', async () => {
    loadEmployee.mockResolvedValue(ok({ rows: [], permanentOutCount: 1 }))
    const res = await empGet(req('/d'), params('e1'))
    expect(res.status).toBe(422)
    expect(await res.text()).toBe('Everyone assigned here is marked permanently out.')
  })
  it('unassigned employee stays a 404 / notFound', async () => {
    loadEmployee.mockResolvedValue({ kind: 'not-found', reason: 'unassigned' })
    expect((await empGet(req('/d'), params('e1'))).status).toBe(404)
    await expect(EmpPage({ ...params('e1'), searchParams: Promise.resolve({}) })).rejects.toThrow('NEXT_NOT_FOUND')
  })
  it('keeps the employee name in both the tab title and the filename', async () => {
    expect(await empMeta({ ...params('e1'), searchParams: Promise.resolve({}) })).toEqual({
      title: 'Promotion Order – Cruz, Juan – Site A – 2026-11-06',
    })
    const res = await empGet(req('/d'), params('e1'))
    expect(res.headers.get('content-disposition')).toBe('inline; filename="Promotion Order - Cruz, Juan - Site A - 2026-11-06.pdf"')
  })
  it('passes only valid UUIDs from ?dets= to the loader', async () => {
    await EmpPage({ ...params('e1'), searchParams: Promise.resolve({ dets: `${DET},garbage,${SIB}` }) })
    expect(loadEmployee).toHaveBeenCalledWith('e1', `${DET},${SIB}`)
  })
})
