import { describe, expect, it, vi } from 'vitest'

// The per-detachment chase-list PDF is the expired-only compliance sheet (owner 2026-11-12): it never reads the hard/soft copy projection.
const h = vi.hoisted(() => ({ rendered: [] as unknown[], rpc: vi.fn(async () => ({ data: null, error: { code: 'XX000' } })) }))
vi.mock('@/lib/admin-rbac/require', () => ({ requireAdminSection: async () => undefined }))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    from: () => ({ select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: { id: 'd1', name: 'Det One' }, error: null }) }) }) }),
    rpc: h.rpc,
  }),
}))
vi.mock('@react-pdf/renderer', () => ({ renderToBuffer: async (el: unknown) => { h.rendered.push(el); return Buffer.from('%PDF-') } }))
vi.mock('@/lib/doc201/read', () => ({ getDoc201LastImport: async () => null }))
vi.mock('../../../overview/queries', () => ({ loadDetachmentDocRows: async () => ({ rows: [] }) }))
vi.mock('@/lib/doc201/pdf/Detachment201Pdf', () => ({ default: () => null }))

import { GET } from './route'

describe('detachment chase-list PDF route', () => {
  it('answers 200 without reading the copy projection: no originals figure on the sheet, nothing logged', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    const res = await GET(new Request('http://x/pdf'), { params: Promise.resolve({ id: 'd1' }) })
    expect(res.status).toBe(200)
    expect(res.headers.get('Content-Type')).toBe('application/pdf')
    expect(h.rendered).toHaveLength(1)
    expect((h.rendered[0] as { props: { data: { counts: object } } }).props.data.counts).not.toHaveProperty('originalsOutstanding')
    expect(h.rpc).not.toHaveBeenCalled()
    expect(err).not.toHaveBeenCalled()
    err.mockRestore()
  })
})
