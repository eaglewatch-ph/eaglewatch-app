import { beforeEach, describe, expect, it, vi } from 'vitest'
import { PDFDocument } from 'pdf-lib'
import sharp from 'sharp'
import { NextRequest } from 'next/server'

const EMP = '11111111-1111-4111-8111-111111111111'
const OTHER_EMP = '22222222-2222-4222-8222-222222222222'
const REC_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const REC_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const REC_X = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'

const state = vi.hoisted(() => ({ signedOut: false, canView: true, rows: [] as unknown[], files: {} as Record<string, Uint8Array>, downloads: [] as string[], audit: vi.fn() }))

vi.mock('server-only', () => ({}))
vi.mock('@/lib/auth', () => ({
  requireAdmin: async () => { if (state.signedOut) throw new Error('NEXT_REDIRECT') },
  getAuthUser: async () => (state.signedOut ? null : { id: 'user-1' }),
}))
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
import { buildCombinedPdf } from '@/lib/employees/combined-pdf'

async function onePagePdf() {
  const d = await PDFDocument.create()
  d.addPage([200, 200])
  return new Uint8Array(await d.save())
}
const row = (id: string, employee_id: string, label: string, sort: number) => ({
  id, employee_id, file_path: `${employee_id}/${id}.pdf`, mime_type: 'application/pdf', document_types: { key: label, label, sort_order: sort },
})
/** Signature + IHDR only: enough for the size check, not a decodable image. */
function pngHeader(w: number, h: number) {
  const b = new Uint8Array(33)
  b.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52])
  const view = new DataView(b.buffer)
  view.setUint32(16, w)
  view.setUint32(20, h)
  return b
}
const webp = async (width: number, height: number) =>
  new Uint8Array(await sharp({ create: { width, height, channels: 3, background: '#888888' } }).webp().toBuffer())
const call = (ids: string[]) => GET(new NextRequest(`http://localhost/x?ids=${ids.join(',')}`), { params: Promise.resolve({ id: EMP }) })

describe('201 Files combined PDF route', () => {
  beforeEach(async () => {
    state.canView = true
    state.signedOut = false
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
    state.files[`${EMP}/${REC_A}.pdf`] = pngHeader(10000, 5000)
    state.rows = [{ ...row(REC_A, EMP, 'Bio-Data', 10), mime_type: 'image/png' }]
    const decode = vi.spyOn(PDFDocument.prototype, 'embedPng')
    const res = await call([REC_A])
    expect(res.status).toBe(200)
    expect(decode).not.toHaveBeenCalled()
    expect(state.audit).toHaveBeenCalledWith(expect.objectContaining({ metadata: expect.objectContaining({ included: 0, skipped: 1 }) }))
    decode.mockRestore()
  })

  // Failure caught: several PNGs, each under the limit, are all decoded and together exhaust memory.
  it('counts the PNG pixel limit across the whole pack, and never decodes a file that is not a PNG', async () => {
    state.files[`${EMP}/${REC_A}.pdf`] = pngHeader(5000, 5000)
    state.files[`${EMP}/${REC_B}.pdf`] = pngHeader(5000, 5000)
    state.rows = [{ ...row(REC_A, EMP, 'Bio-Data', 10), mime_type: 'image/png' }, { ...row(REC_B, EMP, 'TIN', 20), mime_type: 'image/png' }]
    const decode = vi.spyOn(PDFDocument.prototype, 'embedPng').mockRejectedValue(new Error('stub'))
    await call([REC_A, REC_B])
    expect(decode).toHaveBeenCalledTimes(1)
    decode.mockClear()
    state.files[`${EMP}/${REC_A}.pdf`] = new Uint8Array(33)
    await call([REC_A])
    expect(decode).not.toHaveBeenCalled()
    decode.mockRestore()
  })

  // Failure caught: a file only labelled WebP (an SVG) is handed to sharp, which picks another decoder from its bytes and renders it.
  it('never renders a file that is labelled WebP but is something else', async () => {
    const bytes = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect width="10" height="10"/></svg>')
    const { included, skipped } = await buildCombinedPdf({ guardCode: null, generatedAtText: 'now', items: [{ label: 'fake', mimeType: 'image/webp', bytes }] })
    expect(included).toEqual([])
    expect(skipped).toEqual([{ label: 'fake', reason: 'File could not be read' }])
  })

  // Failure caught: a small PNG shut out by the pack's running total is reported as too large itself, so HR never downloads it alone.
  it('says the total limit for a PNG only the running total shuts out, and "too large" for one over the limit by itself', async () => {
    const decode = vi.spyOn(PDFDocument.prototype, 'embedPng').mockRejectedValue(new Error('stub'))
    const png = (label: string, width: number) => ({ label, mimeType: 'image/png', bytes: pngHeader(width, 5000) })
    const { skipped } = await buildCombinedPdf({ guardCode: null, generatedAtText: 'now', items: [png('first', 5000), png('second', 5000), png('huge', 10000)] })
    expect(skipped.slice(1)).toEqual([
      { label: 'second', reason: 'Total size limit reached: download it on its own' },
      { label: 'huge', reason: 'Image too large to merge' },
    ])
    decode.mockRestore()
  })

  // Failure caught: a WebP phone photo is left out of the pack as "File type cannot be merged".
  it('turns a WebP scan into a page', async () => {
    state.files[`${EMP}/${REC_A}.pdf`] = await webp(300, 200)
    state.rows = [{ ...row(REC_A, EMP, 'Bio-Data', 10), mime_type: 'image/webp' }]
    const res = await call([REC_A])
    expect((await PDFDocument.load(new Uint8Array(await res.arrayBuffer()))).getPageCount()).toBe(2) // cover + the photo
    expect(state.audit).toHaveBeenCalledWith(expect.objectContaining({ metadata: expect.objectContaining({ included: 1, skipped: 0 }) }))
  })

  // Failure caught: a small WebP file with enormous dimensions is decoded in full and exhausts memory.
  it('skips a WebP over the pixel limit without decoding it', async () => {
    const bytes = await webp(8000, 6000)
    const decode = vi.spyOn(sharp.prototype, 'toBuffer')
    const { skipped } = await buildCombinedPdf({ guardCode: null, generatedAtText: 'now', items: [{ label: 'huge', mimeType: 'image/webp', bytes }] })
    expect(skipped).toEqual([{ label: 'huge', reason: 'Image too large to merge' }])
    expect(decode).not.toHaveBeenCalled()
    decode.mockRestore()
  })

  // Failure caught: an expired session is redirected to the login page, which the tab then saves as the PDF.
  it('answers 401, not a redirect, when signed out', async () => {
    state.signedOut = true
    expect((await call([REC_A])).status).toBe(401)
  })
})
