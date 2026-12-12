// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest'
import ExcelJS from 'exceljs'
import { LIST_NEEDS_SELECTION_ERROR, MAX_PACK_DETACHMENTS } from '@/lib/doc201/chase-downloads'

// Both Hard copies exporters: the same deployment-section gate as the sibling bring-originals / print-pack routes, ?det= one / many / all,
// the ?types= selection, and a handled error (never Next's raw 500).
const A = '11111111-1111-4111-8111-111111111111'
const B = '22222222-2222-4222-8222-222222222222'
const h = vi.hoisted(() => ({ gate: vi.fn(), load: vi.fn(), render: vi.fn(), title: vi.fn() }))
vi.mock('@/lib/admin-rbac/require', () => ({ requireAdminSection: h.gate }))
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => ({}) }))
vi.mock('@/lib/doc201/compiled-list-title-server', () => ({ loadCompiledListTitle: h.title }))
vi.mock('@/lib/doc201/hard-copies-load', () => ({ loadHardCopySites: h.load }))
vi.mock('@react-pdf/renderer', () => ({ renderToBuffer: h.render, Document: () => null, Page: () => null, Text: () => null, View: () => null, Image: () => null, StyleSheet: { create: (s: unknown) => s }, Font: { register: () => {} } }))

import { GET as pdf } from './pdf/route'
import { HardCopiesList201Pdf, HardCopiesPack201Pdf } from '@/lib/doc201/pdf/HardCopies201Pdf'
import { GET as xlsx } from './xlsx/route'

const site = (id: string, name: string, owed = 1) => ({
  detachmentId: id, detachmentName: name,
  counts: { guards: owed, owed, dueDateSet: 0, pastDue: 0, withSupervisor: 0 },
  rows: owed ? [{ employeeId: `g-${id}`, name: 'Cruz, Alpha', guardCode: 'G1', cells: {}, others: [], owed }] : [],
})
const denied = () => Object.assign(new Error('NEXT_REDIRECT'), { digest: 'NEXT_REDIRECT;replace;/dashboard;307;' })
const rendered = () => h.render.mock.calls[0][0] as { type: unknown; props: { data: any } }

beforeEach(() => {
  vi.resetAllMocks()
  h.gate.mockResolvedValue(undefined)
  h.render.mockResolvedValue(Buffer.from('%PDF-x'))
  h.load.mockResolvedValue([site(A, 'Site A', 2), site(B, 'Site B')])
  h.title.mockResolvedValue('2 detachments')
})

describe.each([['pdf', pdf], ['xlsx', xlsx]] as const)('hard-copies/%s route gate and ?det=', (_kind, GET) => {
  it('is behind the deployment-section gate: a denied caller gets nothing and nothing is loaded', async () => {
    h.gate.mockRejectedValue(denied())
    await expect(GET(new Request('http://x/r'))).rejects.toThrow('NEXT_REDIRECT')
    expect(h.gate).toHaveBeenCalledWith('deployment')
    expect(h.load).not.toHaveBeenCalled()
  })
  it('a malformed, empty or too-long ?det= is a fixed 400 that echoes nothing and loads nothing', async () => {
    const tooMany = Array.from({ length: MAX_PACK_DETACHMENTS + 1 }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`).join(',')
    for (const qs of ['det=not-a-uuid', 'det=', `det=${tooMany}`, `det=${A},oops`]) {
      const res = await GET(new Request(`http://x/r?${qs}`))
      expect(res.status, qs).toBe(400)
      expect(await res.text()).toBe('Invalid detachment selection.')
    }
    expect(h.load).not.toHaveBeenCalled()
  })
  it('passes ?det= (one, many or absent=all) and the ?types= selection to the loader', async () => {
    await GET(new Request(`http://x/r?det=${A},${B},${A.toUpperCase()}&types=nbi_clearance`))
    expect(h.load.mock.calls[0][1]).toMatchObject({ detachmentIds: [A, B], selection: { keys: ['nbi_clearance'], other: false } })
    await GET(new Request('http://x/r'))
    expect(h.load.mock.calls[1][1]).toMatchObject({ detachmentIds: null })
  })
  it('one site that does not exist is a 404', async () => {
    h.load.mockResolvedValue([])
    expect((await GET(new Request(`http://x/r?det=${A}`))).status).toBe(404)
  })
  it('a failed read is a handled error, never an unhandled throw', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {})
    h.load.mockRejectedValue(new Error('boom'))
    const res = await GET(new Request('http://x/r'))
    expect(res.status).toBeGreaterThanOrEqual(500)
    expect(await res.text()).not.toContain('boom')
    err.mockRestore()
  })
})

describe('hard-copies/pdf route output', () => {
  it('one site = the single sheet; many or all = the pack (cover + a run per site)', async () => {
    const one = await pdf(new Request(`http://x/r?det=${A}`))
    expect(one.status).toBe(200)
    expect(one.headers.get('Content-Type')).toBe('application/pdf')
    expect(one.headers.get('Cache-Control')).toBe('private, no-store')
    expect(one.headers.get('Content-Disposition')).toMatch(/^inline; filename="201-hard-copies-site-\d{4}-\d{2}-\d{2}\.pdf"$/)
    expect(rendered().props.data.site.detachmentName).toBe('Site A')

    h.render.mockClear()
    const many = await pdf(new Request(`http://x/r?det=${A},${B}&paper=legal&types=nbi_clearance`))
    expect(many.headers.get('Content-Disposition')).toContain('201-hard-copies-pack-sel2-filtered-legal-')
    expect(rendered().props.data).toMatchObject({ paper: 'LEGAL', docKeys: ['nbi_clearance'] })
    expect(rendered().props.data.sites.map((s: any) => s.detachmentName)).toEqual(['Site A', 'Site B'])

    h.render.mockClear()
    const all = await pdf(new Request('http://x/r'))
    expect(all.headers.get('Content-Disposition')).toMatch(/filename="201-hard-copies-pack-\d{4}/)
    expect(rendered().props.data.paper).toBe('LETTER')
  })
})

describe('hard-copies/pdf ?layout=list', () => {
  it('renders ONE compiled list over the chosen sites, titled with the derived title (a forged ?label= is ignored); the filename says -list', async () => {
    h.title.mockResolvedValue('McDonalds · Xena')
    const res = await pdf(new Request(`http://x/r?det=${A},${B}&layout=list&label=${encodeURIComponent('FORGED')}`))
    expect(h.title.mock.calls[0][1]).toEqual([A, B])
    expect(res.status).toBe(200)
    expect(res.headers.get('Content-Disposition')).toMatch(/filename="201-hard-copies-pack-sel2-list-\d{4}-\d{2}-\d{2}\.pdf"/)
    expect(rendered().type).toBe(HardCopiesList201Pdf)
    expect(rendered().props.data.label).toBe('McDonalds · Xena')
    expect(rendered().props.data.sites.map((s: any) => s.detachmentName)).toEqual(['Site A', 'Site B'])
  })
  it('layout=list without ?det= is the fixed 400 and reads nothing', async () => {
    for (const qs of ['layout=list', 'layout=list&label=x', 'layout=LIST&paper=legal']) {
      const res = await pdf(new Request(`http://x/r?${qs}`))
      expect(res.status, qs).toBe(400)
      expect(await res.text()).toBe(LIST_NEEDS_SELECTION_ERROR)
      expect(res.headers.get('Cache-Control')).toBe('no-store')
    }
    expect(h.load).not.toHaveBeenCalled()
    expect(h.render).not.toHaveBeenCalled()
    expect(h.title).not.toHaveBeenCalled()
  })
  it('a forged ?label= on the page-run pack reaches nothing and no title is loaded', async () => {
    await pdf(new Request(`http://x/r?det=${A},${B}&label=FORGED`))
    expect(h.title).not.toHaveBeenCalled()
    expect(JSON.stringify(rendered().props.data)).not.toContain('FORGED')
  })
  it('one store with layout=list is still the compiled list (an SA group of one store), not the single-site sheet', async () => {
    h.load.mockResolvedValue([site(A, 'Site A', 2)])
    await pdf(new Request(`http://x/r?det=${A}&layout=list`))
    expect(rendered().type).toBe(HardCopiesList201Pdf)
  })
  it('keeps ?types= and ?paper= and applies the same selection to the loader', async () => {
    const res = await pdf(new Request(`http://x/r?det=${A},${B}&layout=list&paper=legal&types=nbi_clearance`))
    expect(res.headers.get('Content-Disposition')).toContain('201-hard-copies-pack-sel2-filtered-legal-list-')
    expect(rendered().props.data).toMatchObject({ paper: 'LEGAL', docKeys: ['nbi_clearance'] })
    expect(h.load.mock.calls[0][1]).toMatchObject({ detachmentIds: [A, B], selection: { keys: ['nbi_clearance'] } })
  })
  it('an unknown layout is the existing page-run pack, not an error', async () => {
    for (const qs of ['layout=lists', 'layout=', "layout=list'--"]) {
      h.render.mockClear()
      const res = await pdf(new Request(`http://x/r?det=${A},${B}&${qs}`))
      expect(res.status, qs).toBe(200)
      expect(rendered().type, qs).toBe(HardCopiesPack201Pdf)
      expect(res.headers.get('Content-Disposition')).not.toContain('-list')
    }
  })
  it('a bad ?det= is still the fixed 400 under layout=list', async () => {
    const res = await pdf(new Request('http://x/r?det=nope&layout=list'))
    expect(res.status).toBe(400)
  })
})

describe('hard-copies/xlsx route output', () => {
  it('downloads a workbook: Summary first, then a sheet per site', async () => {
    const res = await xlsx(new Request('http://x/r'))
    expect(res.status).toBe(200)
    expect(res.headers.get('Content-Type')).toBe('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
    expect(res.headers.get('Content-Disposition')).toMatch(/^attachment; filename="201-hard-copies-pack-\d{4}-\d{2}-\d{2}\.xlsx"$/)
    const wb = new ExcelJS.Workbook()
    await wb.xlsx.load(Buffer.from(await res.arrayBuffer()) as never)
    expect(wb.worksheets.map((w) => w.name)).toEqual(['Summary', 'Site A', 'Site B'])
    h.load.mockResolvedValue([site(A, 'Site A')])
    expect((await xlsx(new Request(`http://x/r?det=${A}`))).headers.get('Content-Disposition')).toContain('201-hard-copies-site-')
  })
})
