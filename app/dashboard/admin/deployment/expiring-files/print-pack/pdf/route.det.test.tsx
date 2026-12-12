import { beforeEach, describe, expect, it, vi } from 'vitest'
import { COPY_ROWS, chaseFixtureRows } from '@/lib/doc201/__tests__/chase-selection-fixtures'
import { MAX_PACK_DETACHMENTS } from '@/lib/doc201/chase-downloads'

// `?det=` restricts the bulk pack to the ticked detachments: validated UUIDs, de-duplicated, capped, only those rendered.
const A = '11111111-1111-4111-8111-111111111111'
const B = '22222222-2222-4222-8222-222222222222'
const C = '33333333-3333-4333-8333-333333333333'
const h = vi.hoisted(() => ({ rendered: [] as any[], loaderArgs: [] as unknown[][], gate: vi.fn() }))
vi.mock('@/lib/admin-rbac/require', () => ({ requireAdminSection: h.gate }))
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => ({ rpc: async () => ({ data: (globalThis as any).__copyRows, error: null }) }) }))
vi.mock('@react-pdf/renderer', () => ({
  renderToBuffer: async (el: unknown) => { h.rendered.push(el); return Buffer.from('%PDF-') },
  Document: () => null, Page: () => null, Text: () => null, View: () => null, Image: () => null, Link: () => null,
  StyleSheet: { create: (s: unknown) => s }, Font: { register: () => {} },
}))
vi.mock('@/lib/doc201/read', () => ({ getDoc201LastImport: async () => null }))
vi.mock('../../overview/queries', () => ({
  // Behaves like the real loader: only the named detachments come back.
  loadAllDetachmentDocRows: async (...a: unknown[]) => {
    h.loaderArgs.push(a)
    const all = [
      { detachmentId: A, detachmentName: 'Det A', rows: chaseFixtureRows().rows },
      { detachmentId: B, detachmentName: 'Det B', rows: chaseFixtureRows().rows },
      { detachmentId: C, detachmentName: 'Det C', rows: chaseFixtureRows().rows },
    ]
    const ids = a[2] as string[] | undefined
    return ids ? all.filter((g) => ids.includes(g.detachmentId)) : all
  },
}))
vi.mock('@/lib/doc201/pdf/BulkChase201Pdf', () => ({ default: () => null }))

import { GET } from './route'

const call = (qs = '') => GET(new Request(`http://x/pdf${qs}`))
const names = () => (h.rendered[0].props.data.detachments as Array<{ detachmentName: string }>).map((d) => d.detachmentName)

beforeEach(() => {
  h.rendered.length = 0; h.loaderArgs.length = 0; h.gate.mockReset().mockResolvedValue(undefined)
  ;(globalThis as any).__copyRows = COPY_ROWS
})

describe('print pack ?det=', () => {
  it('no det = every detachment, filename unchanged', async () => {
    const res = await call()
    expect(names()).toEqual(['Det A', 'Det B', 'Det C'])
    expect(h.loaderArgs[0][2]).toBeUndefined()
    expect(res.headers.get('Content-Disposition')).not.toContain('-sel')
  })

  it('renders only the named detachments, de-duplicated, and marks the filename as a selection', async () => {
    const res = await call(`?det=${C},${A},${C}`)
    expect(res.status).toBe(200)
    expect(h.loaderArgs[0][2]).toEqual([C, A])
    expect(names()).toEqual(['Det A', 'Det C'])
    expect(res.headers.get('Content-Disposition')).toMatch(/201-chase-pack-sel2-\d{4}-\d{2}-\d{2}\.pdf/)
  })

  it('keeps ?types= and ?paper= alongside det', async () => {
    const res = await call(`?det=${B}&types=medical_cert,chest_xray&paper=legal`)
    // Both params reach the loader with the det list …
    expect(h.loaderArgs[0]).toEqual([expect.any(String), ['medical_cert', 'chest_xray'], [B]])
    // … and Det B, with nothing medical to chase, gets no page (the real loader used to drop it itself).
    expect(names()).toEqual([])
    expect(res.headers.get('Content-Disposition')).toContain('201-chase-pack-medical-sel1-legal-')
  })

  it.each([['an invalid UUID', `?det=${A},nope`], ['an empty list', '?det='], ['injection text', `?det=${A}'--`]])(
    'answers a fixed 400 for %s, rendering and loading nothing', async (_n, qs) => {
      const res = await call(qs)
      expect(res.status).toBe(400)
      expect(await res.text()).toBe('Invalid detachment selection.')
      expect(h.loaderArgs).toHaveLength(0)
      expect(h.rendered).toHaveLength(0)
    })

  it('answers 400 above the cap and accepts exactly the cap', async () => {
    const ids = (n: number) => Array.from({ length: n }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`)
    expect((await call(`?det=${ids(MAX_PACK_DETACHMENTS + 1).join(',')}`)).status).toBe(400)
    expect((await call(`?det=${ids(MAX_PACK_DETACHMENTS).join(',')}`)).status).toBe(200)
  })

  it('is behind the gate: a denied caller is bounced before det is even read', async () => {
    h.gate.mockRejectedValue(Object.assign(new Error('NEXT_REDIRECT'), { digest: 'NEXT_REDIRECT;replace;/dashboard;307;' }))
    await expect(call(`?det=nope`)).rejects.toThrow('NEXT_REDIRECT')
    expect(h.loaderArgs).toHaveLength(0)
  })
})
