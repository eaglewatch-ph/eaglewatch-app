import { beforeEach, describe, expect, it, vi } from 'vitest'

// The bulk chase pack is the expired-only compliance pack (owner 2026-11-12): it never reads the hard/soft copy projection, and a guard
// who owes only a paper original is not in it.
const h = vi.hoisted(() => ({
  rendered: [] as unknown[],
  rpc: vi.fn(async (..._a: unknown[]) => ({ data: null as unknown, error: null as unknown })),
  // A site the loader returns with no rows at all: it earns no page and no cover line.
  loadAll: vi.fn(async (..._a: unknown[]) => [{ detachmentId: 'd1', detachmentName: 'Det One', rows: [] }]),
}))
vi.mock('@/lib/admin-rbac/require', () => ({ requireAdminSection: async () => undefined }))
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => ({ rpc: h.rpc }) }))
vi.mock('@react-pdf/renderer', () => ({ renderToBuffer: async (el: unknown) => { h.rendered.push(el); return Buffer.from('%PDF-') } }))
vi.mock('@/lib/doc201/read', () => ({ getDoc201LastImport: async () => null }))
vi.mock('../../overview/queries', () => ({ loadAllDetachmentDocRows: h.loadAll }))
vi.mock('@/lib/doc201/pdf/BulkChase201Pdf', () => ({ default: () => null }))
vi.mock('@/lib/doc201/pdf/CompiledChase201Pdf', () => ({ default: () => null }))

import { GET } from './route'

const packData = () => (h.rendered[0] as { props: { data: { detachments: any[] } } }).props.data
const copyRow = {
  employee_id: 'g1', guard_name: 'Juan', guard_code: 'G1', detachment_id: 'd1', detachment_name: 'Det One', doc_key: 'nbi_clearance', doc_label: 'NBI',
  record_id: 'r1', hard_receipt_id: null, lane: 'current', lane_state: 'active', possession: 'with_guard', deadline: 'none', promised_by: null,
}

beforeEach(() => { h.rendered.length = 0; h.rpc.mockReset() })

describe('bulk chase pack PDF route', () => {
  it('answers 200 without reading the copy projection: no site page for an empty site, no originals flag, nothing logged', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    h.rpc.mockResolvedValue({ data: null, error: { code: 'XX000' } })
    const res = await GET(new Request('http://x/pdf'))
    expect(res.status).toBe(200)
    expect(res.headers.get('Content-Type')).toBe('application/pdf')
    expect(h.rendered).toHaveLength(1)
    expect(packData().detachments).toEqual([])
    expect(packData()).not.toHaveProperty('originalsUnavailable')
    expect(h.rpc).not.toHaveBeenCalled()
    expect(err).not.toHaveBeenCalled()
    err.mockRestore()
  })
  it('a guard who owes only an original is not in the pack, even when the projection would answer', async () => {
    h.rpc.mockResolvedValue({ data: [copyRow], error: null })
    h.loadAll.mockResolvedValueOnce([{ detachmentId: 'd1', detachmentName: 'Det One', rows: [] }])
    const res = await GET(new Request('http://x/pdf'))
    expect(res.status).toBe(200)
    expect(h.rpc).not.toHaveBeenCalled()
    expect(packData().detachments).toEqual([])
    // The loader is no longer asked for clean sites (no keepClean): the pack lists sites with a document need only.
    expect(h.loadAll).toHaveBeenCalledWith(expect.any(String), undefined, undefined)
  })
})
