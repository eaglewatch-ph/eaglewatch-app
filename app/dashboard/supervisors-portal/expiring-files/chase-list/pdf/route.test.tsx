import { beforeEach, describe, expect, it, vi } from 'vitest'
import { NextRequest } from 'next/server'

// The portal chase-list PDF is the expired-only compliance sheet (owner 2026-11-12): it never reads the hard/soft copy projection, and a
// guard who owes only a paper original is not on it.
const h = vi.hoisted(() => ({
  rendered: [] as unknown[],
  rpc: vi.fn(async (..._a: unknown[]) => ({ data: null as unknown, error: null as unknown })),
  access: { isAdmin: true, detachmentIds: [] as string[] },
  lastImport: vi.fn(async (..._a: unknown[]) => null),
  admin: { client: 'service-role' },
}))
vi.mock('@/lib/auth', () => ({ requireSupervisorOrAdmin: async () => h.access }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => h.admin }))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    from: () => ({ select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: { id: 'd1', name: 'Det One' }, error: null }) }) }) }),
    rpc: h.rpc,
  }),
}))
vi.mock('@react-pdf/renderer', () => ({ renderToBuffer: async (el: unknown) => { h.rendered.push(el); return Buffer.from('%PDF-') } }))
vi.mock('@/lib/doc201/read', () => ({ getDoc201LastImport: h.lastImport }))
vi.mock('@/app/dashboard/admin/deployment/expiring-files/overview/queries', () => ({ loadDetachmentDocRows: async () => ({ rows: [] }) }))
vi.mock('@/lib/doc201/pdf/Detachment201Pdf', () => ({ default: () => null }))

import { GET } from './route'

const copyRow = {
  employee_id: 'g1', guard_name: 'Juan', guard_code: 'G1', detachment_id: 'd1', detachment_name: 'Det One', doc_key: 'nbi_clearance', doc_label: 'NBI',
  record_id: 'r1', hard_receipt_id: null, lane: 'current', lane_state: 'active', possession: 'with_guard', deadline: 'none', promised_by: null,
}
const pdfData = () => (h.rendered[0] as { props: { data: { rows: any[]; counts: any } } }).props.data
const call = () => GET(new NextRequest('http://x/dashboard/supervisors-portal/expiring-files/chase-list/pdf?det=d1'))

beforeEach(() => { h.rendered.length = 0; h.rpc.mockReset(); h.lastImport.mockClear(); h.access = { isAdmin: true, detachmentIds: [] } })

describe('supervisor portal chase-list PDF route', () => {
  it('answers 200 without reading the copy projection: no originals figure, nothing logged', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    h.rpc.mockResolvedValue({ data: null, error: { code: 'XX000' } })
    const res = await call()
    expect(res.status).toBe(200)
    expect(res.headers.get('Content-Type')).toBe('application/pdf')
    expect(h.rendered).toHaveLength(1)
    expect(pdfData().rows).toEqual([])
    expect(pdfData().counts).not.toHaveProperty('originalsOutstanding')
    expect(h.rpc).not.toHaveBeenCalled()
    expect(err).not.toHaveBeenCalled()
    err.mockRestore()
  })
  it('does not print a guard who owes only an original, even when the projection would answer', async () => {
    h.rpc.mockResolvedValue({ data: [copyRow], error: null })
    const res = await call()
    expect(res.status).toBe(200)
    expect(h.rpc).not.toHaveBeenCalled()
    expect(pdfData().rows).toEqual([])
    expect(pdfData().counts).toMatchObject({ guards: 0 })
  })
  // Catches: the "data as of" line going blank for a supervisor, or the service-role read running before the site check.
  it('reads the last import with the service role, and not at all for an out-of-scope site', async () => {
    h.access = { isAdmin: false, detachmentIds: ['d1'] }
    expect((await call()).status).toBe(200)
    expect(h.lastImport.mock.calls).toEqual([[h.admin]])
    h.lastImport.mockClear()
    h.access = { isAdmin: false, detachmentIds: ['other'] }
    expect((await call()).status).toBe(404)
    expect(h.lastImport).not.toHaveBeenCalled()
  })
})
