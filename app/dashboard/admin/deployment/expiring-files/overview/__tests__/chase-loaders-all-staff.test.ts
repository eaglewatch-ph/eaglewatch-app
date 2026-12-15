import { beforeEach, describe, expect, it, vi } from 'vitest'

// The chase loaders feed EVERY chase surface (detachment page, both chase-list PDFs, the bulk print pack, the Excel, the Overview drill-down).
// The site supervisor / a Security Assistant / head-office staff sit in `employees` too and ARE chased on the list (owner decision: the
// guards-only drop was rejected). These tests pin that they stay.
const h = vi.hoisted(() => {
  const empRows: { license_expiry_date: string | null; [k: string]: unknown }[] = [
    { id: 'g1', full_name: 'Guard One', guard_code: '1001', position: 'Security Guard', status: 'on_duty', employee_type: 'guard', detachment_id: 'd1', license_expiry_date: null, detachments: { name: 'Alpha' } },
    { id: 'sm', full_name: 'Safety Marshal', guard_code: '1002', position: 'Safety Marshal', status: 'on_duty', employee_type: 'guard', detachment_id: 'd1', license_expiry_date: null, detachments: { name: 'Alpha' } },
    { id: 'sup', full_name: 'Site Supervisor', guard_code: '1003', position: 'Supervisor', status: 'on_duty', employee_type: 'supervisor', detachment_id: 'd1', license_expiry_date: null, detachments: { name: 'Alpha' } },
    { id: 'sa', full_name: 'Sec Assistant', guard_code: '1004', position: 'Security Assistant', status: 'on_duty', employee_type: 'sa', detachment_id: 'd1', license_expiry_date: null, detachments: { name: 'Alpha' } },
    { id: 'off', full_name: 'Office Person', guard_code: '1005', position: 'Administrator', status: 'on_duty', employee_type: 'office', detachment_id: 'd1', license_expiry_date: null, detachments: { name: 'Alpha' } },
  ]
  const selects: string[] = []
  // Employees whose security_license record carries a pending renewal. The marker rides in the SAME employees read as the licence date
  // (one snapshot), as the embedded security_license record the loader's select asks for.
  const pendingLicence: string[] = []
  return { empRows, selects, pendingLicence, fetchAllRows: vi.fn() }
})

// The employees rows as the one read returns them: the pending licence marker embedded on the guard.
const withPendingEmbed = () =>
  h.empRows.map((e) => ({
    ...e,
    employee_document_records: h.pendingLicence.includes(e.id as string) ? [{ pending_renewal_id: 'r1', document_types: { key: 'security_license' } }] : [],
  }))

vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    from: (table: string) => ({
      select: (cols: string) => {
        h.selects.push(`${table}:${cols}`)
        const q: any = {
          table, eq: () => q, not: () => q, in: () => q, order: () => q, limit: async () => ({ data: withPendingEmbed(), error: null }),
          // A SECOND, separate pending-marker query would answer "none pending", as a renewal approved between the two reads would. The
          // loaders must follow the employees read's own snapshot, never this.
          then: (resolve: (v: unknown) => unknown) => Promise.resolve({ data: [], error: null }).then(resolve),
        }
        return q
      },
    }),
  }),
}))
vi.mock('@/lib/dashboard/fetch-all-rows', () => ({ fetchAllRows: h.fetchAllRows }))
vi.mock('@/lib/doc201/read', () => ({
  getDoc201TypeMap: async () => new Map(),
  getDoc201EventTypeMap: async () => new Map(),
  getDoc201Records: async () => [],
}))
vi.mock('@/lib/datetime/request-now', () => ({ getRequestTodayPHT: () => '2026-11-09' }))

import { loadAllDetachmentDocRows, loadDetachmentDocRows } from '../queries'

beforeEach(() => {
  h.selects.length = 0
  h.pendingLicence.length = 0
  h.empRows.forEach((e) => { e.license_expiry_date = null })
  h.fetchAllRows.mockReset()
})

describe('chase loaders keep supervisor / SA / office staff on the list', () => {
  it('loadDetachmentDocRows lists the supervisor, SA and office rows alongside the guards', async () => {
    const { rows } = await loadDetachmentDocRows('d1', '2026-11-09')
    expect(rows.map((r) => r.guard.id).sort()).toEqual(['g1', 'off', 'sa', 'sm', 'sup'])
  })

  it('loadAllDetachmentDocRows (bulk pack) keeps them too', async () => {
    h.fetchAllRows.mockImplementation(async (build: () => { table: string }) => (build().table === 'employees' ? h.empRows : []))
    const groups = await loadAllDetachmentDocRows('2026-11-09')
    const ids = groups.flatMap((g) => g.rows.map((r) => r.guard.id)).sort()
    expect(ids).toEqual(['g1', 'off', 'sa', 'sm', 'sup'])
  })
})

// The RPC behind the overview table (doc201_expired_by_detachment) drops a guard's LESC while a security_license record with a pending
// renewal exists. The chase sheets must treat that licence the same way: pending (muted, not counted), not chased.
describe('chase loaders: a licence under a pending renewal is pending, not chased', () => {
  const lescOf = (rows: { guard: { id: string }; cells: Record<string, any>; expiredCount: number; pendingKeys: string[] }[], id: string) =>
    rows.find((r) => r.guard.id === id)!

  beforeEach(() => {
    h.empRows[0].license_expiry_date = '2026-10-01' // g1: licence expired, renewal pending
    h.empRows[1].license_expiry_date = '2026-10-01' // sm: licence expired, nothing pending
    h.pendingLicence.push('g1')
  })

  it('loadDetachmentDocRows', async () => {
    const { rows, expired } = await loadDetachmentDocRows('d1', '2026-11-09')
    expect(lescOf(rows, 'g1').cells.lesc.pending).toBe(true)
    expect(lescOf(rows, 'g1').expiredCount).toBe(0)
    expect(lescOf(rows, 'g1').pendingKeys).toContain('lesc')
    expect(expired.map((r) => r.guard.id)).toEqual(['sm'])
  })

  it('loadAllDetachmentDocRows (bulk pack)', async () => {
    h.fetchAllRows.mockImplementation(async (build: () => { table: string }) => (build().table === 'employees' ? withPendingEmbed() : []))
    const [group] = await loadAllDetachmentDocRows('2026-11-09')
    expect(lescOf(group.rows, 'g1').cells.lesc.pending).toBe(true)
    expect(lescOf(group.rows, 'g1').expiredCount).toBe(0)
    expect(group.expired.map((r) => r.guard.id)).toEqual(['sm'])
  })
})
