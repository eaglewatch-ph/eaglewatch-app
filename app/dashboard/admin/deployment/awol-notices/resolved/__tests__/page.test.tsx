import { renderToStaticMarkup } from 'react-dom/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'

// The Resolved page's reads: the closed-case list itself, then two side checks (latest back-to-duty requests, discipline links).
// The page is a server component, so it is rendered to static markup; the client is a probe.
const caseRead = vi.hoisted(() => ({ result: { data: [] as unknown[] | null, error: null as unknown, status: 200 }, afterFirstIndexRead: null as null | (() => void), indexReads: 0, calls: [] as Array<{ cols: string; count: boolean; range: [number, number] | null; eq: string[] }> }))
const side = vi.hoisted(() => ({ rbtd: vi.fn(), ias: vi.fn() }))
type Row = { id: string; closed_at: string; employee_id?: string; outcome?: string }
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    from: () => {
      // One builder per query. The light index reads by keyset (.or cursor + .limit), the heavy read by .in chunks paged with .range, and the
      // no-search page by .range with an exact count (like the real API: an offset strictly past the row count is a 416 / PGRST103, no rows and no count; an offset equal to it is a 200 with no rows and the count).
      const st: { ids: string[] | null; cursor: { at: string; id: string } | null; eq: Array<[string, unknown]>; count: boolean; cols: string } = { ids: null, cursor: null, eq: [], count: false, cols: '' }
      const q: Record<string, unknown> = {}
      for (const m of ['not', 'order']) q[m] = () => q
      q.select = (cols: string, opts?: { count?: string }) => { st.cols = cols; st.count = opts?.count === 'exact'; return q }
      q.eq = (col: string, v: unknown) => { st.eq.push([col, v]); return q }
      q.in = (_col: string, v: string[]) => { st.ids = v; return q }
      q.or = (f: string) => {
        const m = /closed_at\.lt\."([^"]+)",and\(closed_at\.eq\."[^"]+",id\.lt\."([^"]+)"\)/.exec(f)
        st.cursor = m ? { at: m[1], id: m[2] } : null
        return q
      }
      // Like the real API: any one request answers at most max_rows (1,000) rows, whatever .limit / .range asks for.
      const answer = (from: number, to: number) => {
        caseRead.calls.push({ cols: st.cols, count: st.count, range: [from, to], eq: st.eq.map(([c, v]) => `${c}=${String(v)}`) })
        const { data } = caseRead.result
        if (!Array.isArray(data)) return Promise.resolve(caseRead.result)
        let rows = (data as Row[]).filter((r) => st.eq.every(([c, v]) => (r as Record<string, unknown>)[c] === v))
        if (st.ids) rows = rows.filter((r) => st.ids!.includes(r.id))
        else {
          rows = [...rows].sort((a, b) => b.closed_at.localeCompare(a.closed_at) || b.id.localeCompare(a.id))
          const c = st.cursor
          if (c) rows = rows.filter((r) => r.closed_at < c.at || (r.closed_at === c.at && r.id < c.id))
        }
        if (st.count && from > 0 && from > rows.length) {
          return Promise.resolve({ data: null, count: null, status: 416, error: { code: 'PGRST103', message: 'Requested range not satisfiable' } })
        }
        return Promise.resolve({ ...caseRead.result, data: rows.slice(from, Math.min(to + 1, from + 1000)), ...(st.count ? { count: rows.length } : {}) })
      }
      q.limit = (n: number) => {
        const out = answer(0, n - 1)
        caseRead.indexReads += 1
        if (caseRead.indexReads === 1) caseRead.afterFirstIndexRead?.()
        return out
      }
      q.range = answer
      return q
    },
  }),
}))
vi.mock('@/lib/movements/links', () => ({ getLatestRbtdsForGuards: (...a: unknown[]) => side.rbtd(...a) }))
vi.mock('@/lib/awol/discipline-link', () => ({ getIasLinksForCases: (...a: unknown[]) => side.ias(...a) }))
vi.mock('@/lib/awol/links', () => ({ getAwolTabHintForGuard: async () => null }))
vi.mock('@/lib/admin-rbac/access', () => ({ getAdminAccess: async () => ({}), canEditSection: () => true }))
vi.mock('@/lib/ui/safe-refresh', () => ({ useSafeRefresh: () => async () => {} }))
vi.mock('../ResolvedNoticesClient', () => ({
  default: ({ rows, total, sideChecksFailed }: { rows: { name: string }[]; total: number; sideChecksFailed: string[] }) => (
    <div data-testid="client" data-rows={rows.length} data-names={rows.map((r) => r.name).join('|')} data-total={total} data-failed={(sideChecksFailed ?? []).join('|')}>No resolved AWOL cases.</div>
  ),
}))

import Page from '../page'

const render = async (params: { q?: string; page?: string; pageSize?: string; outcome?: string; employeeId?: string } = {}) => renderToStaticMarkup(await Page({ searchParams: Promise.resolve(params) }))
const closedCase = (n: number) => ({
  id: `c${n}`, employee_id: `e${n}`, closed_at: new Date(Date.UTC(2026, 8, 30) - n * 60_000).toISOString(), // n = 0 is the newest
   outcome: 'permanent', confirmed_at: null, last_duty_date: '2026-08-30',
  current_notice_sequence: 1, closing_movement_id: null, employees: { full_name: `Guard ${n}`, guard_code: `G${n}` },
  detachments: { name: 'Alpha' }, guard_movement_reports: null, awol_notices: [],
})

describe('AWOL Resolved page reads', () => {
  beforeEach(() => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    caseRead.result = { data: [closedCase(1)], error: null, status: 200 }
    caseRead.afterFirstIndexRead = null
    caseRead.indexReads = 0
    caseRead.calls = []
    side.rbtd.mockReset().mockResolvedValue(new Map())
    side.ias.mockReset().mockResolvedValue(new Map())
  })

  it('a failed case read says "Couldn\'t load the resolved AWOL cases" with Retry, never "No resolved AWOL cases." or "0 closed cases"', async () => {
    // A read error printed as "No resolved AWOL cases." tells the officer there is no history to record outcomes against.
    caseRead.result = { data: null, error: { message: 'boom' }, status: 500 }
    const html = await render()
    expect(html).toContain('Couldn&#x27;t load the resolved AWOL cases')
    expect(html).toContain('Retry')
    expect(html).not.toContain('No resolved AWOL cases.')
    expect(html).not.toContain('0 closed cases')
    expect(html).not.toContain('data-testid="client"')
    expect(console.error).toHaveBeenCalledWith('[awol/resolved] cases', expect.anything())
  })

  it('an error-less status 0 reply is a failed read: Retry alert, never the empty list', async () => {
    // { data: null, error: null, status: 0 } is a request that never reached the server, not "no closed cases".
    caseRead.result = { data: null, error: null, status: 0 }
    const html = await render()
    expect(html).toContain('Couldn&#x27;t load the resolved AWOL cases')
    expect(html).not.toContain('data-testid="client"')
  })

  it('failed back-to-duty and discipline checks still show the list and name both checks', async () => {
    // getLatestRbtdsForGuards used to return an empty map on a chunk error and the discipline read was caught to an empty map: a silent missing chip.
    side.rbtd.mockRejectedValue(new Error('chunk failed'))
    side.ias.mockRejectedValue(new Error('links failed'))
    const html = await render()
    expect(html).toContain('data-rows="1"')
    expect(html).toContain('data-failed="back-to-duty requests|discipline cases"')
  })

  it('with every read healthy no check is named', async () => {
    const html = await render()
    expect(html).toContain('data-failed=""')
  })

  it('1,500 closed cases are all read (the API answers 1,000 per request)', async () => {
    // .limit(2000) came back with 1,000: the list and search silently lost the oldest 500 cases.
    caseRead.result = { data: Array.from({ length: 1500 }, (_, i) => closedCase(i)), error: null, status: 200 }
    const html = await render({ q: 'guard' }) // a search reads the whole index; without one the database pages
    expect(html).toContain('data-total="1500"')
  })

  it('with 2,001 closed cases, searching the oldest guard\'s name finds them, and the last page shows the oldest case', async () => {
    // The page used to read only the newest 2,000 closed cases: the 2,001st (oldest) was unsearchable and unreachable.
    caseRead.result = { data: Array.from({ length: 2001 }, (_, i) => closedCase(i)), error: null, status: 200 }
    let html = await render({ q: 'Guard 2000' })
    expect(html).toContain('data-total="1"')
    expect(html).toContain('data-names="Guard 2000"')
    html = await render({ page: '41', pageSize: '50' })
    expect(html).toContain('data-total="2001"')
    expect(html).toContain('data-names="Guard 2000"')
  })

  it('a case closing between two page reads of the index is not counted twice', async () => {
    // The index used to be read by OFFSET pages: a case closing after the first 1,000 rows were read pushed the 1,000th row into the second page, so it was counted
    // and listed twice (total 1,501 for 1,500 cases that were closed when the read began).
    const cases = Array.from({ length: 1500 }, (_, i) => closedCase(i + 1))
    caseRead.result = { data: cases, error: null, status: 200 }
    caseRead.afterFirstIndexRead = () => {
      caseRead.result = { ...caseRead.result, data: [{ ...closedCase(0), closed_at: '2026-10-01T00:00:00.000Z' }, ...cases] }
    }
    const html = await render({ q: 'guard' }) // the index is only read for a search
    expect(html).toContain('data-total="1500"')
  })

  it('without a search the index is never read: one counted range read answers the visible page, with the same rows and total as the index path', async () => {
    // Catches: every Resolved page load (no search) still reading a light row for every closed case before the one visible page.
    const mixed = Array.from({ length: 120 }, (_, i) => ({ ...closedCase(i), outcome: i % 3 === 0 ? 'returned' : 'permanent' }))
    caseRead.result = { data: mixed, error: null, status: 200 }
    const names = (html: string) => /data-names="([^"]*)"/.exec(html)?.[1]
    const total = (html: string) => /data-total="(\d+)"/.exec(html)?.[1]
    for (const filter of [{ page: '2' }, { outcome: 'returned', page: '2' }, { employeeId: 'e7', page: '1' }, { outcome: 'permanent', employeeId: 'e7', page: '1' }]) {
      caseRead.calls = []
      caseRead.indexReads = 0
      const direct = await render({ ...filter, pageSize: '25' })
      expect(caseRead.indexReads).toBe(0)
      expect(caseRead.calls).toHaveLength(1)
      expect(caseRead.calls[0]).toMatchObject({ count: true, range: [(Number(filter.page) - 1) * 25, Number(filter.page) * 25 - 1] })
      const viaIndex = await render({ ...filter, q: 'guard', pageSize: '25' }) // 'guard' matches every fixture row
      expect(caseRead.indexReads).toBeGreaterThan(0)
      expect(names(direct)).toBe(names(viaIndex))
      expect(total(direct)).toBe(total(viaIndex))
    }
    // spot-check the unfiltered numbers so "both empty" cannot pass
    const html = await render({ page: '2', pageSize: '25' })
    expect(html).toContain('data-total="120"')
    expect(html).toContain('data-rows="25"')
  })

  it('without a search, a page past the end shows the last page (not the error screen) with the true total', async () => {
    // Catches: a stale ?page= (cases were resolved away) answering 416 from the exact-count range read and landing on "Couldn't load".
    caseRead.result = { data: Array.from({ length: 60 }, (_, i) => closedCase(i)), error: null, status: 200 }
    const html = await render({ page: '9', pageSize: '25' })
    expect(html).toContain('data-total="60"')
    expect(html).toContain('data-rows="10"')
    expect(html).toContain('data-names="Guard 50|')
  })

  it('without a search, a page whose offset equals the total (an empty 200, not a 416) still shows the last page', async () => {
    // Catches: ?page=2 with exactly 50 cases at 50 per page answering 200 with [] and count 50: the list said "No resolved AWOL cases." with no pager.
    caseRead.result = { data: Array.from({ length: 50 }, (_, i) => closedCase(i)), error: null, status: 200 }
    const html = await render({ page: '2', pageSize: '50' })
    expect(html).toContain('data-total="50"')
    expect(html).toContain('data-rows="50"')
  })
})
