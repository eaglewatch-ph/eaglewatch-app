import { renderToStaticMarkup } from 'react-dom/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'

// The Guard Requests list page's reads. A failed read must say so, never read as "0 pending" or an empty section.
type Res = { data: unknown[] | null; count: number | null; error: unknown }
const ok = (rows: unknown[] = [], count = rows.length): Res => ({ data: rows, count, error: null })
const db = vi.hoisted(() => ({
  sections: {} as Record<string, unknown>,
  week: null as unknown,
  rpc: null as unknown,
}))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    from: (t: string) => makeQuery(t),
    rpc: () => Promise.resolve(db.rpc),
  }),
}))
function makeQuery(table: string) {
  let status = ''
  const q: Record<string, unknown> = {}
  for (const m of ['select', 'range', 'order', 'gte', 'lte', 'or', 'in', 'overlaps', 'ilike']) q[m] = () => q
  q.eq = (col: string, v: string) => { if (col === 'status') status = v; return q }
  q.then = (res: (v: unknown) => unknown) =>
    Promise.resolve(
      table === 'v_guard_request_queue' ? db.sections[status] : table === 'guard_requests' ? db.week : { data: [], error: null },
    ).then(res)
  return q
}
vi.mock('next/headers', () => ({ headers: async () => new Headers() }))
vi.mock('next/navigation', () => ({
  redirect: (to: string) => { throw new Error(`REDIRECT ${to}`) },
  useRouter: () => ({ refresh: vi.fn() }),
}))
vi.mock('@/lib/auth', () => ({ requireAdmin: async () => ({}) }))
vi.mock('@/lib/admin-rbac/access', () => ({ getAdminAccess: async () => ({}), canEditSection: () => true, canViewSection: () => false }))
vi.mock('@/lib/queue-views/page-defaults', () => ({ resolvePageDefaultRedirect: async () => null }))
vi.mock('../CalendarBranch', () => ({ default: () => <div>calendar</div> }))
vi.mock('../GuardRequestHeadingActions', () => ({ GuardRequestNewButton: () => <button>New Request</button>, GuardRequestExportButton: () => <button>Export</button> }))
vi.mock('@/components/ui/load-failed-alert', () => ({ LoadFailedAlert: ({ what }: { what: string }) => <div role="alert">Couldn&apos;t load {what}</div> }))
// The client wrapper is heavy; print what the page hands it.
vi.mock('../GuardRequestClient', () => ({
  default: (p: { sections: Array<{ taxonomy: { id: string }; totalRows: number; loadFailed?: boolean }>; metrics: Array<{ label: string; value: unknown; unavailable?: boolean; hint?: string }> }) => (
    <div>
      {p.sections.map((s) => <p key={s.taxonomy.id}>{`section ${s.taxonomy.id}: ${s.loadFailed ? 'FAILED' : s.totalRows}`}</p>)}
      {p.metrics.map((m) => <p key={m.label}>{`tile ${m.label}: ${m.unavailable ? 'UNAVAILABLE' : String(m.value)}${m.hint ? ` (${m.hint})` : ''}`}</p>)}
    </div>
  ),
}))

import Page from '../page'

const render = async (sp: Record<string, string> = {}) => renderToStaticMarkup(await Page({ searchParams: Promise.resolve(sp) }))

const ROW = {
  id: 'r1', request_type: 'vacation_leave', status: 'pending', subject_guard_id: 'g1', filing_supervisor_id: null, detachment_id: 'd1',
  start_date: '2026-12-20', end_date: '2026-12-22', filed_at: '2026-12-10T01:00:00Z', created_at: '2026-12-10T01:00:00Z', reason: null, admin_note: null,
  request_letter_url: null, proof_ticket_url: null, guard_full_name: 'Juan Dela Cruz', guard_code: 'G1', guard_position: 'SG', guard_photo_url: null, detachment_name: 'Det One',
}
const FAILED = { data: null, count: null, error: { code: '08006', message: 'network down' } }

describe('guard request list page reads', () => {
  beforeEach(() => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    db.sections = { pending: ok([ROW], 7), flagged: ok(), approved: ok(), cancelled: ok() }
    db.week = { data: null, count: 4, error: null }
    db.rpc = { data: [{ median_decision_hours: '3', open_count: 7, oldest_pending_days: '2' }], error: null }
  })

  it('a failed Pending read shows the load-failed alert and no "0" count for that section', async () => {
    // The Pending section read ignored its error: a dropped connection showed an empty Pending list, so an admin saw "nothing waiting".
    db.sections = { ...db.sections, pending: FAILED }
    const html = await render()
    expect(html).toContain('Couldn&#x27;t load the pending requests')
    expect(html).toContain('section pending: FAILED')
    expect(html).toContain('section flagged: 0')
  })

  it.each(['flagged', 'approved', 'cancelled'])('a failed %s read shows the alert for that section only', async (status) => {
    db.sections = { ...db.sections, [status]: FAILED }
    const html = await render()
    expect(html).toContain(`Couldn&#x27;t load the ${status} requests`)
    expect(html).toContain(`section ${status}: FAILED`)
    expect(html).toContain('section pending: 7')
  })

  it('a failed metrics call shows the Pending and Oldest tiles as unavailable, never "Pending 0"', async () => {
    // get_queue_metrics errors were swallowed into open_count 0, so the Pending tile read 0 over a queue with work in it.
    db.rpc = { data: null, error: { message: 'rpc down' } }
    const html = await render()
    expect(html).toContain('tile Pending: UNAVAILABLE')
    expect(html).toContain('tile Oldest pending: UNAVAILABLE')
    expect(html).not.toContain('tile Pending: 0')
    expect(html).toContain('tile Approved this week: 4')
  })

  it('a failed week count shows the Approved-this-week tile as unavailable, not 0', async () => {
    db.week = { data: null, count: null, error: { message: 'count failed' } }
    const html = await render()
    expect(html).toContain('tile Approved this week: UNAVAILABLE')
    expect(html).toContain('tile Pending: 7')
  })

  it('allow: when every read works there is no alert and the tiles show their numbers', async () => {
    const html = await render()
    expect(html).not.toContain('role="alert"')
    expect(html).toContain('tile Pending: 7')
    expect(html).toContain('tile Oldest pending: 2d')
    expect(html).toContain('section pending: 7')
  })

  it('a section page past the end goes back to its first page instead of showing a Retry that cannot work', async () => {
    // PostgREST answers 416 when ?approved_page= is beyond the last row; that is not a failed read.
    db.sections = { ...db.sections, approved: { data: null, count: null, error: { code: 'PGRST103', message: 'Requested range not satisfiable' } } }
    const err = await render({ approved_page: '3', q: 'juan' }).catch((e: Error) => e)
    expect(String((err as Error).message)).toMatch(/^REDIRECT .*q=juan/)
    expect(String((err as Error).message)).not.toContain('approved_page')
  })

  it('a later section page that came back empty with no error (offset equals the count) goes back to its first page', async () => {
    // The only row on page 2 left the section: the refresh reads offset 10 of 10, which PostgREST answers with an empty 200, not a 416.
    db.sections = { ...db.sections, approved: ok([], 10) }
    const err = await render({ approved_page: '2', q: 'juan' }).catch((e: Error) => e)
    expect(String((err as Error).message)).toMatch(/^REDIRECT .*q=juan/)
    expect(String((err as Error).message)).not.toContain('approved_page')
    // First page empty is just an empty section, no redirect.
    db.sections = { ...db.sections, approved: ok([], 0) }
    expect(await render()).toContain('section approved: 0')
  })

  it('a week count response with no count (no error) shows the tile as unavailable, not 0', async () => {
    db.week = { data: null, count: null, error: null }
    expect(await render()).toContain('tile Approved this week: UNAVAILABLE')
  })

  it('the Queue tab says approved and cancelled show the last 30 days; All requests does not', async () => {
    expect(await render()).toContain('Approved and cancelled: last 30 days')
    expect(await render({ tab: 'all' })).not.toContain('last 30 days')
  })

  it('the tabs carry the search, type, detachment and horizon to each other', async () => {
    const html = await render({ q: 'juan', type: 'transfer', det: 'd1', days: '14' })
    const hrefs = [...html.matchAll(/href="([^"]*tab=[^"]*)"/g)].map((m) => m[1])
    expect(hrefs.length).toBeGreaterThanOrEqual(3)
    expect(hrefs.every((h) => h.includes('q=juan') && h.includes('type=transfer') && h.includes('det=d1') && h.includes('days=14'))).toBe(true)
  })
})
