import { describe, expect, it, vi, beforeEach } from 'vitest'

// getArchiveSignedUrl signs the file behind an archive row with the service role. The 'dmc-documents' rows (system-generated DMC sheets and their
// signed scans) must follow the 'manhour-dmc' view right, not only the archive's parent 'manhour' key: an admin barred from the DMC section must
// not get a one-hour link to a sheet the section itself hides from them (#3175).
const h = vi.hoisted(() => ({
  views: new Set<string>(),
  row: null as { bucket: string | null; file_path: string | null } | null,
  signed: [] as [string, string, unknown][],
}))

vi.mock('@/lib/auth', () => ({ requireAdmin: async () => undefined }))
vi.mock('@/lib/admin-rbac/require', () => ({
  requireSectionEdit: async () => ({ ok: true }),
  requireSectionView: async () => ({ ok: true }),
}))
vi.mock('@/lib/admin-rbac/access', () => ({
  getAdminAccess: async () => ({}),
  canViewSection: (_access: unknown, key: string) => h.views.has(key),
}))
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({
    from: () => ({ select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: h.row, error: null }) }) }) }),
    storage: {
      from: (bucket: string) => ({
        createSignedUrl: async (path: string, _ttl: number, opts?: unknown) => { h.signed.push([bucket, path, opts]); return { data: { signedUrl: `https://signed.invalid/${bucket}/${path}` }, error: null } },
      }),
    },
  }),
}))
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => ({}) }))
vi.mock('@/lib/rate-limit/wrap', () => ({ gate: async () => ({ allowed: true }), rateLimitError: () => ({ message: 'limited' }) }))
vi.mock('@/lib/audit-log', () => ({ logAuditEvent: vi.fn(), AUDIT_ACTIONS: { manhour: {} } }))

import { getArchiveSignedUrl } from '../actions'

beforeEach(() => {
  h.views = new Set(['manhour'])
  h.row = null
  h.signed = []
})

describe('getArchiveSignedUrl: DMC rows follow the manhour-dmc view right', () => {
  // The failure caught: a distinct 'Forbidden.' for a live dmc-documents row vs 'Document not found.' for a voided / missing one tells an admin barred
  // from the DMC section whether a known sheet id is still live (v_manhour_archive only holds unvoided rows). Both answers must be identical.
  it('refuses a dmc-documents row to an admin who may view the archive but not the DMC section, with the same answer as a missing row', async () => {
    h.row = null
    const missing = await getArchiveSignedUrl('row-1')
    h.row = { bucket: 'dmc-documents', file_path: 'det/P1/payroll/signed.pdf' }
    const r = await getArchiveSignedUrl('row-1')
    expect(r).toEqual({ ok: false, error: 'Document not found.' })
    expect(r).toEqual(missing)
    expect(h.signed).toEqual([])
  })

  it('signs a dmc-documents row for an admin who may view the DMC section', async () => {
    h.views.add('manhour-dmc')
    h.row = { bucket: 'dmc-documents', file_path: 'det/P1/payroll/signed.pdf' }
    const r = await getArchiveSignedUrl('row-1')
    expect(r.ok).toBe(true)
    expect(h.signed).toEqual([['dmc-documents', 'det/P1/payroll/signed.pdf', undefined]])
  })

  it('still signs an archived manhour-documents row without the DMC right', async () => {
    h.row = { bucket: 'manhour-documents', file_path: 'det/dmc/x-a.pdf' }
    const r = await getArchiveSignedUrl('row-2')
    expect(r.ok).toBe(true)
    expect(h.signed).toEqual([['manhour-documents', 'det/dmc/x-a.pdf', undefined]])
  })
})

describe('getArchiveSignedUrl: disposition follows the file kind', () => {
  // Failure caught: an inline-signed spreadsheet makes the browser download it into the empty tab the page opened for it, leaving that tab behind.
  it.each(['det/dmc/x-a.xlsx', 'det/dmc/x-a.XLS'])('signs the spreadsheet %s as an attachment', async (file_path) => {
    h.row = { bucket: 'manhour-documents', file_path }
    expect((await getArchiveSignedUrl('row-3')).ok).toBe(true)
    expect(h.signed).toEqual([['manhour-documents', file_path, { download: true }]])
  })

  // Failure caught: an attachment-signed PDF would download instead of previewing in place, and an unknown type would lose its tab.
  it.each(['det/dmc/x-a.pdf', 'det/dmc/x-a.docx'])('keeps %s signed inline', async (file_path) => {
    h.row = { bucket: 'manhour-documents', file_path }
    expect((await getArchiveSignedUrl('row-4')).ok).toBe(true)
    expect(h.signed).toEqual([['manhour-documents', file_path, undefined]])
  })
})
