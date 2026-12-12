import { renderToStaticMarkup } from 'react-dom/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'

// The Backfill page's reads: the AWOL-status guards, the cases read (decides who already has a case), then three side
// checks (latest AWOL movement dates, last duty dates from attendance, back-to-duty requests). The page is a server
// component, so it is rendered to static markup; the client is a probe.
const reads = vi.hoisted(() => ({
  employees: { data: [] as unknown[] | null, error: null as unknown, status: 200 },
  awol_cases: { data: [] as unknown[] | null, error: null as unknown },
  guard_movement_reports: { data: [] as unknown[] | null, error: null as unknown },
}))
const side = vi.hoisted(() => ({ dates: vi.fn(), rbtd: vi.fn() }))
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({
    from: (table: keyof typeof reads) => {
      const q: Record<string, unknown> = {}
      for (const m of ['select', 'in', 'order']) q[m] = () => q
      q.then = (res: (v: unknown) => unknown, rej: (e: unknown) => unknown) => Promise.resolve(reads[table]).then(res, rej)
      return q
    },
  }),
}))
vi.mock('@/lib/awol/backfill-queries', () => ({ getLatestPresentDates: (...a: unknown[]) => side.dates(...a) }))
vi.mock('@/lib/movements/links', () => ({
  getPendingRbtdsForGuards: (...a: unknown[]) => side.rbtd(...a),
  rbtdStatusShortLabel: () => '',
}))
vi.mock('@/lib/datetime/request-now', () => ({ getRequestTodayPHT: () => '2026-10-09' }))
vi.mock('@/lib/admin-rbac/access', () => ({ getAdminAccess: async () => ({}), canEditSection: () => true }))
vi.mock('@/lib/ui/safe-refresh', () => ({ useSafeRefresh: () => async () => {} }))
vi.mock('../BackfillClient', () => ({
  default: ({ rows, sideChecksFailed }: { rows: { dtrLastPresent: string | null; dtrReadFailed: boolean; alreadyHasCase: boolean }[]; sideChecksFailed: string[] }) => (
    <div data-testid="client" data-rows={rows.length} data-has-case={rows.filter((r) => r.alreadyHasCase).length}
      data-dates={rows.map((r) => r.dtrLastPresent ?? '-').join(',')} data-dtr-failed={rows.map((r) => (r.dtrReadFailed ? 'x' : '-')).join(',')} data-failed={(sideChecksFailed ?? []).join('|')}>Every guard marked AWOL has a case.</div>
  ),
}))

import Page from '../page'

const render = async () => renderToStaticMarkup(await Page())
const guard = { id: 'e1', full_name: 'Guard One', guard_code: 'G1', status: 'awol_unverified', detachment_id: 'd1', detachments: { name: 'Alpha', status: 'operational' } }

describe('AWOL Backfill page reads', () => {
  beforeEach(() => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    reads.employees = { data: [guard], error: null, status: 200 }
    reads.awol_cases = { data: [], error: null }
    reads.guard_movement_reports = { data: [], error: null }
    side.dates.mockReset().mockResolvedValue({ dates: new Map([['e1', '2026-09-30']]), failedIds: [] })
    side.rbtd.mockReset().mockResolvedValue(new Map())
  })

  it('a failed guards read says "Couldn\'t load the guards with no case" with Retry, never "Every guard marked AWOL has a case."', async () => {
    // A read error printed as "Every guard marked AWOL has a case." tells the officer every AWOL guard already has a case.
    reads.employees = { data: null, error: { message: 'boom' }, status: 500 }
    const html = await render()
    expect(html).toContain('Couldn&#x27;t load the guards with no case')
    expect(html).toContain('Retry')
    expect(html).not.toContain('Every guard marked AWOL has a case.')
    expect(html).not.toContain('data-testid="client"')
    expect(console.error).toHaveBeenCalledWith('[awol] backfill guards', expect.anything())
  })

  it('an error-less status 0 guards reply is a failed read: Retry alert, never the all-clear', async () => {
    // { data: null, error: null, status: 0 } is a request that never reached the server, not "no guards".
    reads.employees = { data: null, error: null, status: 0 }
    const html = await render()
    expect(html).toContain('Couldn&#x27;t load the guards with no case')
    expect(html).toContain('Retry')
    expect(html).not.toContain('data-testid="client"')
  })

  it('a failed cases read gets the same alert: without it the list would offer guards the server then skips', async () => {
    reads.awol_cases = { data: null, error: { message: 'boom' } }
    const html = await render()
    expect(html).toContain('Couldn&#x27;t load the guards with no case')
    expect(html).not.toContain('data-testid="client"')
  })

  it('a failed date pre-fill still shows the list with blank dates and names the check', async () => {
    // Blank date boxes after a failed read look like "no attendance on record" and the cases would be born without a date.
    side.dates.mockRejectedValue(new Error('dtr failed'))
    side.rbtd.mockRejectedValue(new Error('rbtd failed'))
    const html = await render()
    expect(html).toContain('data-rows="1"')
    expect(html).toContain('data-dates="-"')
    expect(html).toContain('data-failed="last duty dates from attendance|back-to-duty requests"')
    expect(side.dates).toHaveBeenCalledWith(expect.anything(), ['e1'], { strict: true })
  })

  it('one guard whose date read failed: the other keeps its pre-filled date, only the failed row is marked, the warning names the check', async () => {
    reads.employees = { data: [guard, { ...guard, id: 'e2', full_name: 'Guard Two', guard_code: 'G2' }], error: null, status: 200 }
    side.dates.mockResolvedValue({ dates: new Map([['e1', '2026-09-30']]), failedIds: ['e2'] })
    const html = await render()
    expect(html).toContain('data-dates="2026-09-30,-"')
    expect(html).toContain('data-dtr-failed="-,x"')
    expect(html).toContain('data-failed="last duty dates from attendance"')
  })

  it('with every read healthy no check is named', async () => {
    const html = await render()
    expect(html).toContain('data-dates="2026-09-30"')
    expect(html).toContain('data-failed=""')
  })
})
