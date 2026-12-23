import { beforeEach, describe, expect, it, vi } from 'vitest'
import { PDFDocument } from 'pdf-lib'
import { NextRequest } from 'next/server'

const EMP = '11111111-1111-4111-8111-111111111111'
const OTHER_EMP = '22222222-2222-4222-8222-222222222222'
const REC_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const REC_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const REC_X = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'

const state = vi.hoisted(() => ({ canView: true, rows: [] as unknown[], files: {} as Record<string, Uint8Array>, downloads: [] as string[], audit: vi.fn() }))

vi.mock('@/lib/auth', () => ({ requireAdmin: async () => {}, getAuthUser: async () => ({ id: 'user-1' }) }))
vi.mock('@/lib/admin-rbac/access', () => ({ getAdminAccess: async () => ({}), canViewSection: () => state.canView }))
vi.mock('@/lib/rate-limit/wrap', () => ({ gate: async () => ({ allowed: true }) }))
vi.mock('@/lib/audit-log', () => ({ logAuditEvent: (i: unknown) => { state.audit(i); return Promise.resolve() } }))
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({
    from: (table: string) => ({
      select: () => ({
        in: async () => ({ data: state.rows, error: null }),
        eq: () => ({ maybeSingle: async () => ({ data: table === 'employees' ? { guard_code: 'G-001' } : null, error: null }) }),
      }),
    }),
    storage: { from: () => ({ download: async (p: string) => { state.downloads.push(p); return { data: new Blob([state.files[p] as BlobPart]), error: null } } }) },
  }),
}))

import { GET } from '../route'

async function onePagePdf() {
  const d = await PDFDocument.create()
  d.addPage([200, 200])
  return new Uint8Array(await d.save())
}
const row = (id: string, employee_id: string, label: string, sort: number) => ({
  id, employee_id, file_path: `${employee_id}/${id}.pdf`, mime_type: 'application/pdf', document_types: { key: label, label, sort_order: sort },
})
const call = (ids: string[]) => GET(new NextRequest(`http://localhost/x?ids=${ids.join(',')}`), { params: Promise.resolve({ id: EMP }) })

describe('201 Files combined PDF route', () => {
  beforeEach(async () => {
    state.canView = true
    state.downloads = []
    state.audit.mockReset()
    const pdf = await onePagePdf()
    state.files = { [`${EMP}/${REC_A}.pdf`]: pdf, [`${EMP}/${REC_B}.pdf`]: pdf, [`${OTHER_EMP}/${REC_X}.pdf`]: pdf }
  })

  // Failure caught: the selected scans do not arrive as one file (cover missing, a record dropped) or the export leaves no audit trail.
  it('merges two of the employee\'s records behind a cover page and audits the export', async () => {
    state.rows = [row(REC_A, EMP, 'Bio-Data', 20), row(REC_B, EMP, 'TIN', 10)]
    const res = await call([REC_A, REC_B])
    expect(res.status).toBe(200)
    expect(res.headers.get('Content-Type')).toBe('application/pdf')
    const out = await PDFDocument.load(new Uint8Array(await res.arrayBuffer()))
    expect(out.getPageCount()).toBe(3) // cover + one page per scan
    expect(state.audit).toHaveBeenCalledWith(expect.objectContaining({ action: 'doc201.combined_pdf_export', metadata: expect.objectContaining({ record_ids: [REC_A, REC_B] }) }))
  })

  // Failure caught: a record id of another guard in the list puts that guard's scan into this employee's pack.
  it('refuses the whole request when one id belongs to another employee', async () => {
    state.rows = [row(REC_A, EMP, 'Bio-Data', 20), row(REC_X, OTHER_EMP, 'TIN', 10)]
    const res = await call([REC_A, REC_X])
    expect(res.status).toBe(400)
    expect(state.audit).not.toHaveBeenCalled()
  })

  // Failure caught: free text in the ids reaches the database filter.
  it('refuses an id that is not a UUID', async () => {
    expect((await call(['not-a-uuid'])).status).toBe(400)
  })

  // Failure caught: a staff account without HR view downloads an employee's 201 scans.
  it('refuses a user without the HR section', async () => {
    state.canView = false
    state.rows = [row(REC_A, EMP, 'Bio-Data', 20)]
    const res = await call([REC_A])
    expect(res.status).toBe(403)
    expect(state.audit).not.toHaveBeenCalled()
  })

  // Failure caught: 40 large scans are all pulled into memory at once and the function dies.
  it('leaves out, without downloading, a file that would pass the total size limit', async () => {
    // the first file's real bytes already count, so a second one stored at the whole budget cannot fit
    state.rows = [row(REC_A, EMP, 'Bio-Data', 10), { ...row(REC_B, EMP, 'TIN', 20), file_size: 100 * 1024 * 1024 }]
    const res = await call([REC_A, REC_B])
    expect(res.status).toBe(200)
    expect(state.downloads).toEqual([`${EMP}/${REC_A}.pdf`])
    expect(state.audit).toHaveBeenCalledWith(expect.objectContaining({ metadata: expect.objectContaining({ included: 1, skipped: 1 }) }))
  })

  // Failure caught: a small PNG file with enormous dimensions is decoded pixel by pixel and exhausts memory.
  it('skips a PNG over the pixel limit before it is decoded', async () => {
    const header = new Uint8Array(33)
    const view = new DataView(header.buffer)
    view.setUint32(16, 10000)
    view.setUint32(20, 5000)
    state.files[`${EMP}/${REC_A}.pdf`] = header
    state.rows = [{ ...row(REC_A, EMP, 'Bio-Data', 10), mime_type: 'image/png' }]
    const decode = vi.spyOn(PDFDocument.prototype, 'embedPng')
    const res = await call([REC_A])
    expect(res.status).toBe(200)
    expect(decode).not.toHaveBeenCalled()
    expect(state.audit).toHaveBeenCalledWith(expect.objectContaining({ metadata: expect.objectContaining({ included: 0, skipped: 1 }) }))
    decode.mockRestore()
  })
})
