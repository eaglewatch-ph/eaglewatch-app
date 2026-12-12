import { describe, expect, it, vi } from 'vitest'

// The per-detachment page hands ChaseGrid the checklist link for THIS site and no "Bring original" notes (screen = pack, owner 2026-11-12).
const h = vi.hoisted(() => ({ last: null as null | { fileDate: string | null; importedAt: string } }))
vi.mock('next/navigation', () => ({ notFound: () => { throw new Error('notFound') } }))
vi.mock('@/components/nav/breadcrumbs/BreadcrumbContext', () => ({ BreadcrumbName: () => null }))
vi.mock('@/lib/admin-rbac/require', () => ({ requireAdminSection: async () => undefined }))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    from: () => ({ select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: { id: 'd1', name: 'Det One' }, error: null }) }) }) }),
    rpc: async () => ({
      data: [{ employee_id: 'g1', guard_name: 'Ana', guard_code: 'G1', detachment_id: 'd1', detachment_name: 'Det One', doc_key: 'nbi_clearance', doc_label: 'NBI', record_id: 'r1',
        hard_receipt_id: null, lane: 'current', lane_state: 'active', possession: 'with_guard', deadline: 'none', promised_by: null }], error: null }),
  }),
}))
vi.mock('@/lib/datetime/request-now', () => ({ getRequestTodayPHT: () => '2026-11-09' }))
vi.mock('@/lib/doc201/read', () => ({ getDoc201LastImport: async () => h.last, getDoc201TypeMap: async () => new Map() }))
vi.mock('../../overview/queries', () => ({ loadDetachmentDocRows: async () => ({ rows: [] }), loadExpiredHistory: async () => null, getTypeIdByKey: async () => ({}) }))
vi.mock('@/lib/doc201/detachment-targets-server', () => ({ loadDetachmentTarget: async () => null }))
vi.mock('../../overview/ExpiredHistorySection', () => ({ default: () => null }))
vi.mock('@/components/doc201/ChaseGrid', () => ({ default: () => null }))

import Page from './page'

// Page -> <div> children; ChaseGrid is the element whose props carry bringOriginalsHref.
const chaseProps = async () => {
  const tree: any = await Page({ params: Promise.resolve({ id: 'd1' }), searchParams: Promise.resolve({}) })
  const kids: any[] = tree.props.children.flat(Infinity)
  return kids.find((k) => k?.props?.pdfHref)!.props
}

describe('detachment page chase grid', () => {
  it('labels the data by the export as-of date, with the import day secondary only when it differs (#1763)', async () => {
    h.last = { fileDate: '2026-11-03', importedAt: '2026-11-05T02:00:00Z' }
    expect((await chaseProps()).dataAsOfLabel).toBe('Data as of Nov 3, 2026 · imported Nov 5, 2026')
    h.last = { fileDate: null, importedAt: '2026-11-05T02:00:00Z' }
    expect((await chaseProps()).dataAsOfLabel).toBe('Data as of Nov 5, 2026')
    h.last = null
    expect((await chaseProps()).dataAsOfLabel).toBeNull()
  })
  it('links the checklist for this detachment and passes no Bring original notes', async () => {
    const p = await chaseProps()
    expect(p.bringOriginalsHref).toBe('/dashboard/admin/deployment/expiring-files/bring-originals/pdf?det=d1')
    expect(p).not.toHaveProperty('bringByGuard')
  })
  it('hands the grid both download bases (selection-free: the grid appends ?types=) and no server-side selection', async () => {
    const p = await chaseProps()
    expect(p.pdfHref).toBe('/dashboard/admin/deployment/expiring-files/detachment/d1/pdf')
    expect(p.xlsxHref).toBe('/dashboard/admin/deployment/expiring-files/detachment/d1/xlsx')
    expect(p).not.toHaveProperty('initialRouteKey')
  })
})
