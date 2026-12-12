import { beforeEach, describe, expect, it, vi } from 'vitest'
import { chaseFixtureRows } from '@/lib/doc201/__tests__/chase-selection-fixtures'
import { buildChaseListRows } from '@/lib/doc201/chase-list'

// `?layout=list` on the bulk chase pack: ONE compiled table instead of the cover + a page-run per detachment. Parsed like ?paper=
// (unknown value = the existing layout, never a 400); ?det= stays strict.
const A = '11111111-1111-4111-8111-111111111111'
const B = '22222222-2222-4222-8222-222222222222'
const h = vi.hoisted(() => ({ rendered: [] as any[], gate: vi.fn(), title: vi.fn() }))
vi.mock('@/lib/admin-rbac/require', () => ({ requireAdminSection: h.gate }))
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => ({}) }))
vi.mock('@react-pdf/renderer', () => ({
  renderToBuffer: async (el: unknown) => { h.rendered.push(el); return Buffer.from('%PDF-') },
  Document: () => null, Page: () => null, Text: () => null, View: () => null, Image: () => null, Link: () => null,
  StyleSheet: { create: (s: unknown) => s }, Font: { register: () => {} },
}))
vi.mock('@/lib/doc201/compiled-list-title-server', () => ({ loadCompiledListTitle: h.title }))
vi.mock('@/lib/doc201/read', () => ({ getDoc201LastImport: async () => null }))
vi.mock('../../overview/queries', () => ({
  loadAllDetachmentDocRows: async (...a: unknown[]) => {
    const all = [
      { detachmentId: A, detachmentName: 'Det A', rows: chaseFixtureRows().rows },
      { detachmentId: B, detachmentName: 'Det B', rows: chaseFixtureRows().rows },
    ]
    const ids = a[2] as string[] | undefined
    return ids ? all.filter((g) => ids.includes(g.detachmentId)) : all
  },
}))

import { GET } from './route'
import { LIST_NEEDS_SELECTION_ERROR } from '@/lib/doc201/chase-downloads'
import BulkChase201Pdf from '@/lib/doc201/pdf/BulkChase201Pdf'
import CompiledChase201Pdf from '@/lib/doc201/pdf/CompiledChase201Pdf'

const call = (qs = '') => GET(new Request(`http://x/pdf${qs}`))
const el = () => h.rendered[0] as { type: unknown; props: { data: any } }
const perDet = buildChaseListRows(chaseFixtureRows().rows).map((r) => r.guard.fullName)

beforeEach(() => { h.rendered.length = 0; h.gate.mockReset().mockResolvedValue(undefined); h.title.mockReset().mockResolvedValue('McDonalds · Marlon, Leonor') })

describe('print pack ?layout=list', () => {
  it('no layout = the page-run pack, filename unchanged', async () => {
    const res = await call(`?det=${A},${B}`)
    expect(el().type).toBe(BulkChase201Pdf)
    expect(res.headers.get('Content-Disposition')).not.toContain('-list')
  })

  it('layout=list renders the compiled sheet: one row per guard per detachment, detachment then guard, "Name - Detachment" cells', async () => {
    const res = await call(`?det=${A},${B}&layout=list`)
    expect(res.status).toBe(200)
    expect(el().type).toBe(CompiledChase201Pdf)
    const names = (el().props.data.rows as Array<{ name: string }>).map((r) => r.name)
    expect(names).toEqual([...perDet.map((n) => `${n} - Det A`), ...perDet.map((n) => `${n} - Det B`)])
    expect(el().props.data.counts.guards).toBe(perDet.length * 2)
    expect(el().props.data.paper).toBe('LETTER')
  })

  it('names the file with -list after the pack\'s own suffixes, and drops -min<N> (a list has no pages to scope)', async () => {
    const res = await call(`?det=${A},${B}&layout=list&paper=legal&minGuards=5`)
    expect(res.headers.get('Content-Disposition')).toMatch(/201-chase-pack-sel2-legal-list-\d{4}-\d{2}-\d{2}\.pdf/)
    // minGuards cuts nothing from the list: every chosen guard is there
    expect(el().props.data.rows).toHaveLength(perDet.length * 2)
  })

  it('titles the list from the derived title of the chosen ids (loader called with exactly them), never from ?label=', async () => {
    await call(`?det=${A},${B}&layout=list&label=${encodeURIComponent('FORGED TITLE')}`)
    expect(h.title).toHaveBeenCalledTimes(1)
    expect(h.title.mock.calls[0][1]).toEqual([A, B])
    expect(el().props.data.label).toBe('McDonalds · Marlon, Leonor')
    expect(JSON.stringify(el().props.data)).not.toContain('FORGED')
  })

  it('a forged ?label= on a non-list request reaches nothing, and the title loader is not even called', async () => {
    await call(`?det=${A}&label=FORGED`)
    expect(el().type).toBe(BulkChase201Pdf)
    expect(h.title).not.toHaveBeenCalled()
    expect(JSON.stringify(el().props.data)).not.toContain('FORGED')
  })

  it('layout=list without ?det= is the fixed 400, before any heavy load', async () => {
    for (const qs of ['?layout=list', '?layout=LIST&label=x', '?layout=list&paper=legal']) {
      const res = await call(qs)
      expect(res.status, qs).toBe(400)
      expect(await res.text()).toBe(LIST_NEEDS_SELECTION_ERROR)
      expect(res.headers.get('Content-Type')).toContain('text/plain')
      expect(res.headers.get('Cache-Control')).toBe('no-store')
    }
    expect(h.rendered).toHaveLength(0)
    expect(h.title).not.toHaveBeenCalled()
  })

  it('an unknown layout is the existing pack (no 400), and a label alone changes nothing', async () => {
    for (const qs of ['?layout=lists', '?layout=', `?layout=list%27--`, '?label=Hello']) {
      h.rendered.length = 0
      const res = await call(qs)
      expect(res.status, qs).toBe(200)
      expect(el().type, qs).toBe(BulkChase201Pdf)
    }
  })

  it('keeps ?types= (scope label, matrix columns) under layout=list', async () => {
    await call(`?det=${A}&layout=list&types=medical_cert,chest_xray`)
    expect(el().props.data.docKeys).toEqual(['medical_cert', 'chest_xray'])
    expect(el().props.data.scopeLabel).toEqual(expect.any(String))
  })

  it('a bad ?det= is still the fixed 400 under layout=list, rendering nothing', async () => {
    const res = await call('?det=nope&layout=list')
    expect(res.status).toBe(400)
    expect(h.rendered).toHaveLength(0)
  })

  it('is behind the gate', async () => {
    h.gate.mockRejectedValue(Object.assign(new Error('NEXT_REDIRECT'), { digest: 'NEXT_REDIRECT;replace;/dashboard;307;' }))
    await expect(call(`?det=${A}&layout=list`)).rejects.toThrow('NEXT_REDIRECT')
    expect(h.rendered).toHaveLength(0)
  })
})
