import { describe, it, expect, vi, beforeEach } from 'vitest'

// Row-scoped UIR reads (migration 20261201100200) hide an out-of-scope UIR from an SA as if it did not
// exist, so the page's "visible but not yours" redirect never sees the row. The SA must still be sent
// back to the queue (as before the row scope), not shown a 404; an admin reads every row, so a miss
// there is a real 404.

vi.mock('next/navigation', () => ({
  redirect: vi.fn((to: string) => { throw new Error(`REDIRECT:${to}`) }),
  notFound: vi.fn(() => { throw new Error('NOT_FOUND') }),
}))

const access = { userId: 'user-1', isAdmin: false, roles: ['sa'], storeIds: ['store-a'], detachmentIds: ['det-a'] }
let row: Record<string, unknown> | null = null
let readError: { code: string } | null = null
// dar_supervisor_coverage rows the viewer can read (the alias match runs in the app) and whether that read fails.
let coverageRows: Array<Record<string, unknown>> = []
let coverageError: { code: string } | null = null

vi.mock('@/lib/auth', () => ({
  requireSaOrAdminPage: vi.fn(async () => access),
  assertSaUirAccess: vi.fn((a: typeof access, storeId: string | null, detachmentId: string | null) =>
    a.isAdmin || (!!storeId && a.storeIds.includes(storeId)) || (!!detachmentId && a.detachmentIds.includes(detachmentId))),
}))
vi.mock('@/lib/admin-rbac/require', () => ({ requireSectionViewPage: vi.fn(async () => undefined) }))
vi.mock('@/lib/admin-rbac/access', () => ({
  getAdminAccess: vi.fn(async () => null),
  canEditSection: vi.fn(() => true),
}))
vi.mock('@/lib/ai-grammar/review-hint', () => ({ reviewHint: vi.fn(async () => false) }))
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: vi.fn(() => {
    // The live-share-link probe: a chain that ends in "no token".
    const q: Record<string, unknown> = {}
    for (const m of ['from', 'select', 'eq', 'is', 'gt', 'limit']) q[m] = () => q
    q.maybeSingle = async () => ({ data: null, error: null })
    return q
  }),
}))
vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn(async () => {
    const q: Record<string, unknown> = {}
    let table = ''
    for (const m of ['select', 'eq', 'is', 'neq', 'gte', 'lte', 'lt', 'order', 'limit']) q[m] = () => q
    q.from = (t: string) => { table = t; return q }
    q.maybeSingle = async () => ({ data: row, error: readError })
    // fetchAllRows pages with .range(): only the coverage read goes through it here.
    q.range = async () => table === 'dar_supervisor_coverage'
      ? { data: coverageError ? null : coverageRows, error: coverageError, status: 200 }
      : { data: [], error: null, status: 200 }
    return q
  }),
}))

import Page from '../page'

const QUEUE = '/dashboard/reports/securityassistant/uir'
const run = () => Page({ params: Promise.resolve({ id: 'uir-1' }) })

describe('SA UIR detail gate', () => {
  beforeEach(() => {
    access.isAdmin = false
    row = null
    readError = null
    coverageRows = []
    coverageError = null
  })

  it('an SA who cannot read the row (out of scope or gone) goes back to the queue', async () => {
    await expect(run()).rejects.toThrow(`REDIRECT:${QUEUE}`)
  })

  it('an SA who reads a row outside their sites goes back to the queue', async () => {
    row = { id: 'uir-1', store_id: 'store-z', detachment_id: 'det-z' }
    await expect(run()).rejects.toThrow(`REDIRECT:${QUEUE}`)
  })

  it('a failed read shows the fixed retry text and logs, instead of redirecting the SA to the queue', async () => {
    readError = { code: 'XX000' }
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const out = await run()
    expect(JSON.stringify(out)).toContain('reload to try again')
    expect(spy).toHaveBeenCalledWith('[uir-detail] read failed', expect.objectContaining({ uirId: 'uir-1' }))
    spy.mockRestore()
  })

  it('an admin who cannot find the row gets a 404', async () => {
    access.isAdmin = true
    await expect(run()).rejects.toThrow('NOT_FOUND')
  })

  describe('covering SA (coverage arm of the row-scope read policy)', () => {
    const covering = (over: Record<string, unknown> = {}) => ({
      id: 'cov-1', detachment_id: 'det-z', covering_from: '2026-11-10', covering_until: '2026-11-12',
      employees: { user_id: 'user-1', linked_user_ids: [] }, ...over,
    })
    // incident_date 2026-11-11 01:00 PHT (= 2026-11-10T17:00Z): the Manila date is the 11th, the UTC date the 10th.
    const uirRow = { id: 'uir-1', store_id: null, detachment_id: 'det-z', incident_date: '2026-11-10T17:00:00Z', created_at: '2026-11-11T02:00:00Z', review_status: 'pending', guard_id: 'g1' }

    function findByType(node: unknown, type: unknown, out: Array<{ props: Record<string, unknown> }> = []) {
      if (!node || typeof node !== 'object') return out
      const el = node as { type?: unknown; props?: { children?: unknown } & Record<string, unknown> }
      if (el.type === type) out.push(el as { props: Record<string, unknown> })
      const kids = el.props?.children
      for (const k of Array.isArray(kids) ? kids : [kids]) findByType(k, type, out)
      return out
    }

    it('reads the UIR view-only: no redirect, and the review controls get canEdit=false', async () => {
      row = uirRow
      coverageRows = [covering()]
      const out = await run()
      const { default: UirDecisionBar } = await import('../../UirDecisionBar')
      const { default: UirReviewForm } = await import('../../UirReviewForm')
      const bars = findByType(out, UirDecisionBar)
      const forms = findByType(out, UirReviewForm)
      expect(bars).toHaveLength(1)
      expect(bars[0].props.canEdit).toBe(false)
      expect(forms[0].props.canEdit).toBe(false)
      expect(JSON.stringify(out)).toContain('Covering — view only')
    })

    // #2170: the guard's home store is one of the viewer's own stores, but the UIR sits at the covered detachment.
    it('own store_id on a covered-detachment row is still view-only (no edit controls)', async () => {
      row = { ...uirRow, store_id: 'store-a' }
      coverageRows = [covering()]
      const out = await run()
      const { default: UirDecisionBar } = await import('../../UirDecisionBar')
      const { default: UirReviewForm } = await import('../../UirReviewForm')
      expect(findByType(out, UirDecisionBar)[0].props.canEdit).toBe(false)
      expect(findByType(out, UirReviewForm)[0].props.canEdit).toBe(false)
      expect(JSON.stringify(out)).toContain('Covering — view only')
    })

    it('a window that ends before the incident date does not admit the SA', async () => {
      row = uirRow
      // ends 2 days before: the Manila date (11th) and the 12 h night-tail date (10th) both fall outside it (a window ending on the 10th admits this 01:00 row)
      coverageRows = [covering({ covering_until: '2026-11-09' })]
      await expect(run()).rejects.toThrow(`REDIRECT:${QUEUE}`)
    })

    it('a window of another person (or another site) does not admit the SA', async () => {
      row = uirRow
      coverageRows = [covering({ employees: { user_id: 'user-9', linked_user_ids: [] } }), covering({ detachment_id: 'det-q' })]
      await expect(run()).rejects.toThrow(`REDIRECT:${QUEUE}`)
    })

    it('a failed coverage read shows the retry text, not the queue redirect', async () => {
      row = uirRow
      coverageError = { code: 'XX000' }
      const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
      const out = await run()
      expect(JSON.stringify(out)).toContain('reload to try again')
      spy.mockRestore()
    })
  })
})
