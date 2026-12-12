import { describe, it, expect, vi, beforeEach } from 'vitest'

// A recording query builder: every chained call is logged, and the query resolves to the count answer when it was started with `head: true`.
type Call = [string, ...unknown[]]
const h = vi.hoisted(() => ({
  gate: vi.fn(), adminCalls: [] as Array<{ table: string; head: boolean; calls: Call[] }>, sessionTables: [] as string[],
  total: 40, liveSince: '2026-12-01T00:00:00.000Z' as string | null,
  /** Make the reports count ('count') or page ('page') read answer with an error, like a dropped connection. */
  fail: null as 'count' | 'page' | 'count0' | 'page0' | null,
}))
function builder(table: string) {
  const rec = { table, head: false, calls: [] as Call[] }
  h.adminCalls.push(rec)
  const b: unknown = new Proxy({}, {
    get: (_t, prop: string) => {
      if (prop === 'then') return (res: (v: unknown) => void) => res(table === 'accessibility_address_check_settings' ? { data: { live_since: h.liveSince }, error: null } : rec.head ? (h.fail === 'count' ? { count: null, error: { message: 'down' } } : h.fail === 'count0' ? { count: null, data: null, error: null, status: 0 } : { count: h.total, error: null }) : (h.fail === 'page' ? { data: null, error: { message: 'down' } } : h.fail === 'page0' ? { data: null, error: null, status: 0 } : { data: [], error: null }))
      return (...args: unknown[]) => {
        rec.calls.push([prop, ...args])
        if (prop === 'select' && (args[1] as { head?: boolean } | undefined)?.head) rec.head = true
        return b
      }
    },
  })
  return b
}
vi.mock('server-only', () => ({}))
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => ({ from: (t: string) => { h.sessionTables.push(t); return builder('session:' + t) } }) }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => ({ from: (t: string) => builder(t) }), hasAdminClient: () => true }))
vi.mock('@/lib/supabase/chunked-in', () => ({ selectInChunks: async () => [], selectInChunksStrict: async () => [], selectAllInChunks: async () => [] }))
vi.mock('@/lib/employee-search', () => ({ searchEmployees: async () => [] }))
vi.mock('@/lib/datetime/request-now', () => ({ getRequestNow: () => Date.parse('2026-12-20T00:00:00.000Z'), getRequestTodayPHT: () => '2026-12-20' }))
vi.mock('@/lib/accessibility/address-check/read-gate', () => ({ addressCheckReadAllowed: h.gate }))
vi.mock('@/lib/accessibility/address-check/hr-loader', () => ({ loadCheckLabels: async () => ({ labels: new Map(), liveSince: null }) }))

import { loadSubmissionsSection, loadSubmissionsForExport } from '../loader'

const reports = () => h.adminCalls.filter((c) => c.table === 'accessibility_reports')

beforeEach(() => {
  vi.clearAllMocks()
  h.adminCalls.length = 0
  h.sessionTables.length = 0
  h.gate.mockResolvedValue(true)
  h.liveSince = '2026-12-01T00:00:00.000Z'
  h.fail = null
})

describe('Submissions ?check= filter', () => {
  it('check_filter_applies_before_count_and_range: the count and the page both run on the filtered rows, and page 2 is clamped from the FILTERED total', async () => {
    h.total = 40 // 40 filtered rows = 2 pages of 25; a request for page 9 must land on page 2 (range 25-49), not on the unfiltered total
    const section = await loadSubmissionsSection({ status: 'changed', page: 9, q: '', fromDate: null, toDate: null, check: 'flagged' })
    const [count, page] = reports()
    for (const q of [count, page]) {
      const select = q.calls.find((c) => c[0] === 'select')![1] as string
      expect(select).toContain('accessibility_address_checks!inner')
      expect(q.calls).toContainEqual(['eq', 'accessibility_address_checks.status', 'flagged'])
    }
    expect(count.head).toBe(true)
    expect(page.calls).toContainEqual(['range', 25, 49])
    expect(section).toMatchObject({ total: 40, page: 2 })
    // the service-only table needs the admin client: the session client never read the reports
    expect(h.sessionTables).not.toContain('accessibility_reports')
  })

  it('waiting_excludes_overdue: once the go-live is 7 days old, Waiting keeps only rows submitted after the cutoff; Unconfirmed > 7 days keeps the rest (no row under both labels)', async () => {
    // now = 2026-12-20, go-live 12-01: the cutoff is 12-13
    await loadSubmissionsSection({ status: 'changed', page: 1, q: '', fromDate: null, toDate: null, check: 'waiting' })
    const waiting = reports()[0]
    expect(waiting.calls).toContainEqual(['eq', 'accessibility_address_checks.status', 'waiting'])
    expect(waiting.calls).toContainEqual(['gt', 'accessibility_address_checks.submitted_at', '2026-12-13T00:00:00.000Z'])
    h.adminCalls.length = 0
    await loadSubmissionsSection({ status: 'changed', page: 1, q: '', fromDate: null, toDate: null, check: 'overdue' })
    expect(reports()[0].calls).toContainEqual(['lte', 'accessibility_address_checks.submitted_at', '2026-12-13T00:00:00.000Z'])
  })

  it('waiting_before_go_live_is_7_days_old: nobody is overdue yet, so Waiting is every waiting row (no age predicate)', async () => {
    h.liveSince = '2026-12-18T00:00:00.000Z'
    await loadSubmissionsSection({ status: 'changed', page: 1, q: '', fromDate: null, toDate: null, check: 'waiting' })
    const names = reports()[0].calls.map((c) => c[0])
    expect(names).not.toContain('gt')
    expect(names).not.toContain('lte')
  })

  it('refuses the filtered read before any admin-client query unless the read gate passes', async () => {
    h.gate.mockResolvedValue(false)
    await expect(loadSubmissionsSection({ status: 'changed', page: 1, q: '', fromDate: null, toDate: null, check: 'flagged' })).rejects.toThrow(/Forbidden/)
    expect(reports()).toHaveLength(0)
  })

  it('no filter is the unchanged query: session client, no check embed', async () => {
    await loadSubmissionsSection({ status: 'changed', page: 1, q: '', fromDate: null, toDate: null })
    expect(h.sessionTables).toContain('accessibility_reports')
    expect(reports()).toHaveLength(0)
  })

  it('csv_export_uses_same_filter: the export applies the same embed and status filter, and refuses without the gate', async () => {
    await loadSubmissionsForExport({ q: '', fromDate: null, toDate: null, type: 'all', check: 'confirmed' })
    const q = reports()[0]
    expect(q.calls.find((c) => c[0] === 'select')![1] as string).toContain('accessibility_address_checks!inner')
    expect(q.calls).toContainEqual(['eq', 'accessibility_address_checks.status', 'confirmed'])
    h.gate.mockResolvedValue(false)
    await expect(loadSubmissionsForExport({ q: '', fromDate: null, toDate: null, type: 'all', check: 'confirmed' })).rejects.toThrow(/Forbidden/)
  })
})

// Failure caught: a dropped count or page read only logged a warning and answered "0 rows", so the All submissions tab said "nothing filed" on a
// connection failure and staff read an empty history as a real one. The section now says it failed.
describe('Submissions section read failures', () => {
  // Failure caught (R1-B3): supabase-js answers a dropped connection as { data: null, error: null, status: 0 }; that read as an empty section / a short last CSV page.
  it.each(['count', 'page', 'count0', 'page0'] as const)('a failed %s read marks the section failed instead of empty', async (which) => {
    h.fail = which
    const section = await loadSubmissionsSection({ status: 'changed', page: 1, q: '', fromDate: null, toDate: null })
    expect(section.failed).toBe(true)
  })

  it('CONTROL: a clean read is not marked failed', async () => {
    const section = await loadSubmissionsSection({ status: 'changed', page: 1, q: '', fromDate: null, toDate: null })
    expect(section.failed).toBeFalsy()
  })

  // Failure caught: the CSV loop logged and broke on a failed page, so the download held only the pages read so far and looked complete.
  it.each(['page', 'page0'] as const)('the export throws on a failed %s read instead of returning the rows read so far', async (which) => {
    h.fail = which
    await expect(loadSubmissionsForExport({ q: '', fromDate: null, toDate: null, type: 'all' })).rejects.toThrow(/could not be read/)
  })
})
