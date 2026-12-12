import { renderToStaticMarkup } from 'react-dom/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'

// The Resolved page's reads: the closed-case list itself, then two side checks (latest back-to-duty requests, discipline links).
// The page is a server component, so it is rendered to static markup; the client is a probe.
const caseRead = vi.hoisted(() => ({ result: { data: [] as unknown[] | null, error: null as unknown, status: 200 }, afterFirstIndexRead: null as null | (() => void), indexReads: 0 }))
const side = vi.hoisted(() => ({ rbtd: vi.fn(), ias: vi.fn() }))
type Row = { id: string; closed_at: string }
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    from: () => {
      // One builder per query. The light index reads by keyset (.or cursor + .limit), the heavy read by .in chunks paged with .range.
      const st: { ids: string[] | null; cursor: { at: string; id: string } | null } = { ids: null, cursor: null }
      const q: Record<string, unknown> = {}
      for (const m of ['select', 'not', 'eq', 'order']) q[m] = () => q
      q.in = (_col: string, v: string[]) => { st.ids = v; return q }
      q.or = (f: string) => {
        const m = /closed_at\.lt\."([^"]+)",and\(closed_at\.eq\."[^"]+",id\.lt\."([^"]+)"\)/.exec(f)
        st.cursor = m ? { at: m[1], id: m[2] } : null
        return q
      }
      // Like the real API: any one request answers at most max_rows (1,000) rows, whatever .limit / .range asks for.
      const answer = (from: number, to: number) => {
        const { data } = caseRead.result
        if (!Array.isArray(data)) return Promise.resolve(caseRead.result)
        let rows = data as Row[]
        if (st.ids) rows = rows.filter((r) => st.ids!.includes(r.id))
        else {
          rows = [...rows].sort((a, b) => b.closed_at.localeCompare(a.closed_at) || b.id.localeCompare(a.id))
          const c = st.cursor
          if (c) rows = rows.filter((r) => r.closed_at < c.at || (r.closed_at === c.at && r.id < c.id))
        }
        return Promise.resolve({ ...caseRead.result, data: rows.slice(from, Math.min(to + 1, from + 1000)) })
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

const render = async (params: { q?: string; page?: string; pageSize?: string } = {}) => renderToStaticMarkup(await Page({ searchParams: Promise.resolve(params) }))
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
    const html = await render()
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
    const html = await render()
    expect(html).toContain('data-total="1500"')
  })
})
