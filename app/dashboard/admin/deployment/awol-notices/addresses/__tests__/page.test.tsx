import { renderToStaticMarkup } from 'react-dom/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'

// The Addresses page reads every open case (session client), then the mailing addresses (service role, strict). The page is a server
// component, so it is rendered to static markup; the client is a probe that always says "0 guards with open cases".
// The case read is paged by id (fetchKeysetRows), so the stand-in query answers like the API: `data` rows ordered by id, strictly after the
// `id.gt."<cursor>"` of an `.or()`, at most 1,000 per request. A non-array `data` (a failed read) is answered as is.
const reads = vi.hoisted(() => ({ cases: { data: [] as unknown[] | null, error: null as unknown, status: 200 }, pii: vi.fn() }))
const byId = vi.hoisted(() => {
  let src: unknown[] | null = null, sorted: unknown[] = []
  return (data: unknown[]) => {
    if (src !== data) (src = data), (sorted = [...data].sort((a, b) => ((a as { id: string }).id < (b as { id: string }).id ? -1 : 1)))
    return sorted
  }
})
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => {
    // The client itself must not be thenable (it is awaited); only the query chain is.
    const state = { after: null as string | null, limit: Infinity }
    const q: Record<string, unknown> = {}
    for (const m of ['select', 'is', 'order']) q[m] = () => q
    q.or = (expr: string) => ((state.after = /^id\.gt\."(.*)"$/.exec(expr)?.[1] ?? null), q)
    q.limit = (n: number) => ((state.limit = n), q)
    q.then = (ok: (v: unknown) => unknown, bad: (e: unknown) => unknown) => {
      const { data } = reads.cases
      if (!Array.isArray(data)) return Promise.resolve(reads.cases).then(ok, bad)
      const sorted = byId(data)
      const from = state.after === null ? 0 : sorted.findIndex((r) => (r as { id: string }).id > state.after!)
      const page = from < 0 ? [] : sorted.slice(from, from + Math.min(state.limit, 1000))
      return Promise.resolve({ ...reads.cases, data: page }).then(ok, bad)
    }
    return { from: () => q }
  },
}))
vi.mock('@/lib/employees/pii-lookup', () => ({ loadEmployeePii: (...a: unknown[]) => reads.pii(...a) }))
vi.mock('@/lib/admin-rbac/access', () => ({ getAdminAccess: async () => ({}), canEditSection: () => true }))
vi.mock('@/lib/ui/safe-refresh', () => ({ useSafeRefresh: () => async () => {} }))
vi.mock('../AddressesClient', () => ({
  default: ({ rows }: { rows: { guardCode: string }[] }) => (
    <div data-testid="client" data-rows={rows.length} data-first={rows[0]?.guardCode} data-last={rows.at(-1)?.guardCode}>0 guards with open cases</div>
  ),
}))
vi.mock('../AddressImportPanel', () => ({ default: () => <div data-testid="import" /> }))

import Page from '../page'

const render = async () => renderToStaticMarkup(await Page())
const oneCase = { id: 'c1', employee_id: 'e1', confirmed_at: null, current_notice_sequence: 0, last_duty_date: '2026-09-30', employees: { full_name: 'Guard One', guard_code: 'G1' }, detachments: { name: 'Alpha' }, awol_notices: [] }

describe('AWOL Addresses page reads', () => {
  beforeEach(() => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    reads.cases = { data: [oneCase], error: null, status: 200 }
    reads.pii.mockReset().mockResolvedValue(new Map())
  })

  it('a failed cases read says "Couldn\'t load the guards with open cases" with Retry, never "0 guards with open cases"', async () => {
    // A read error printed as an empty report tells the officer no guard has an open case, so no address needs fixing.
    reads.cases = { data: null, error: { message: 'boom' }, status: 500 }
    const html = await render()
    expect(html).toContain('Couldn&#x27;t load the guards with open cases')
    expect(html).toContain('Retry')
    expect(html).not.toContain('0 guards with open cases')
    expect(html).not.toContain('data-testid="client"')
    expect(console.error).toHaveBeenCalledWith('[awol/addresses] cases', expect.anything())
  })

  it('a failed address read is the same alert in place of the report, not the generic error page', async () => {
    // loadEmployeePii throws on a failed chunk; an unhandled throw replaced the whole page, and a "blank" address for everyone would mislead.
    reads.pii.mockRejectedValue(new Error('chunk failed'))
    const html = await render()
    expect(html).toContain('Couldn&#x27;t load the guards with open cases')
    expect(html).not.toContain('data-testid="client"')
  })

  it('with every read healthy the report and the import panel show', async () => {
    const html = await render()
    expect(html).toContain('data-rows="1"')
    expect(html).toContain('data-testid="import"')
    expect(html).not.toContain('Couldn&#x27;t')
  })

  // n open cases, one per guard. Case i has last duty date i days after 2026-01-01, but the ids run the other way, so the id-ordered read
  // returns the latest duty date first and the page has to sort them back (earliest first, G-00000 on top).
  const manyCases = (n: number) =>
    Array.from({ length: n }, (_, i) => ({
      ...oneCase,
      id: `case-${String(n - 1 - i).padStart(6, '0')}`,
      employee_id: `emp-${i}`,
      last_duty_date: new Date(Date.UTC(2026, 0, 1 + i)).toISOString().slice(0, 10),
      employees: { full_name: `Guard Number ${i}`, guard_code: `G-${String(i).padStart(5, '0')}` },
    }))

  it('more than 1,000 open cases: the report gets every guard, including those past the first 1,000, earliest last duty date first', async () => {
    // The API answers 1,000 rows per request: a single read stopped there, so every case past the 1,000th dropped out of the tier counts and the Bounced chip.
    reads.cases = { data: manyCases(2050), error: null, status: 200 }
    const html = await render()
    expect(html).toContain('data-rows="2050"')
    expect(html).toContain('data-first="G-00000"')
    expect(html).toContain('data-last="G-02049"')
    expect(html).not.toContain('Couldn&#x27;t')
  })

  it('a read that reaches the read ceiling is the failed-read alert, not a partial report', async () => {
    // A report over a cut list would print wrong tier counts and a wrong "% complete" as if they were whole.
    reads.cases = { data: manyCases(200_001), error: null, status: 200 }
    const html = await render()
    expect(html).toContain('Couldn&#x27;t load the guards with open cases')
    expect(html).not.toContain('data-testid="client"')
    expect(console.error).toHaveBeenCalledWith('[awol/addresses] cases', expect.anything())
  })
})
