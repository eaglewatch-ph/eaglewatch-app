import { renderToStaticMarkup } from 'react-dom/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'

// The Active page's reads: the case list itself, then four side checks (earlier cases, who is due, back-to-duty
// requests, discipline links). The page is a server component, so it is rendered to static markup; the client is a probe.
const caseRead = vi.hoisted(() => ({ result: { data: [] as unknown[] | null, error: null as unknown } as { data: unknown[] | null; error: unknown; status?: number } }))
const side = vi.hoisted(() => ({
  prior: vi.fn(), due: vi.fn(), rbtd: vi.fn(), ias: vi.fn(),
}))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => {
    const q: Record<string, unknown> = {}
    for (const m of ['from', 'select', 'is', 'not']) q[m] = () => q
    q.order = () => Promise.resolve(caseRead.result)
    return q
  },
}))
vi.mock('@/lib/awol/repeat-awol', () => ({ loadPriorAwolCounts: (...a: unknown[]) => side.prior(...a) }))
vi.mock('@/lib/awol/batch-queries', () => ({ loadDueItems: (...a: unknown[]) => side.due(...a) }))
vi.mock('@/lib/movements/links', () => ({ getPendingRbtdsForGuards: (...a: unknown[]) => side.rbtd(...a) }))
vi.mock('@/lib/awol/discipline-link', () => ({ getIasLinksForCases: (...a: unknown[]) => side.ias(...a) }))
vi.mock('@/lib/awol/links', () => ({ getAwolTabHintForGuard: async () => null }))
vi.mock('@/lib/employees/pii-lookup', () => ({ loadEmployeePii: async () => new Map() }))
const settingsRead = vi.hoisted(() => ({ fail: false }))
vi.mock('@/lib/awol/settings', () => ({
  getAwolSettings: async () => {
    if (settingsRead.fail) throw new Error('settings read failed')
    return { returnedAmberDays: 7, returnedRedDays: 14, mailedStaleDays: 10 }
  },
}))
vi.mock('@/lib/datetime/request-now', () => ({ getRequestTodayPHT: () => '2026-10-09' }))
vi.mock('@/lib/admin-rbac/access', () => ({ getAdminAccess: async () => ({}), canEditSection: () => true }))
vi.mock('@/lib/ui/safe-refresh', () => ({ useSafeRefresh: () => async () => {} }))
vi.mock('../../AwolNewItemsBanner', () => ({ AwolNewItemsBanner: () => null }))
vi.mock('../ActiveNoticesClient', () => ({
  default: ({ rows, sideChecksFailed }: { rows: unknown[]; sideChecksFailed: string[] }) => (
    <div data-testid="client" data-rows={rows.length} data-failed={(sideChecksFailed ?? []).join('|')}>No active AWOL cases</div>
  ),
}))

import Page from '../page'

const render = async () => renderToStaticMarkup(await Page({ searchParams: Promise.resolve({}) }))
const oneCase = { id: 'c1', employee_id: 'e1', detachment_id: 'd1', last_duty_date: '2026-09-30', current_notice_sequence: 0, reason: 'AWOL', hold_state: 'none', employees: { full_name: 'Guard One', guard_code: 'G1' }, detachments: { name: 'Alpha' }, awol_notices: [] }

describe('AWOL Active page reads', () => {
  beforeEach(() => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    caseRead.result = { data: [oneCase], error: null }
    side.prior.mockReset().mockResolvedValue(new Map())
    side.due.mockReset().mockResolvedValue([])
    side.rbtd.mockReset().mockResolvedValue(new Map())
    side.ias.mockReset().mockResolvedValue(new Map())
    settingsRead.fail = false
  })

  it('a failed case read says "Couldn\'t load the active AWOL cases" with Retry, never the all-clear list', async () => {
    // A read error printed as "No active AWOL cases" tells the officer nobody is AWOL.
    caseRead.result = { data: null, error: { message: 'boom' } }
    const html = await render()
    expect(html).toContain('Couldn&#x27;t load the active AWOL cases')
    expect(html).toContain('Retry')
    expect(html).not.toContain('No active AWOL cases')
    expect(html).not.toContain('data-testid="client"')
    expect(console.error).toHaveBeenCalledWith('[awol] active cases', expect.anything())
  })

  it('an error-less status 0 case reply is a failed read: Retry alert, never the all-clear', async () => {
    // { data: null, error: null, status: 0 } is a request that never reached the server, not "no active cases".
    caseRead.result = { data: null, error: null, status: 0 }
    const html = await render()
    expect(html).toContain('Couldn&#x27;t load the active AWOL cases')
    expect(html).toContain('Retry')
    expect(html).not.toContain('No active AWOL cases')
    expect(html).not.toContain('data-testid="client"')
    expect(console.error).toHaveBeenCalledWith('[awol] active cases', expect.anything())
  })

  it('a failed earlier-cases read still shows the list and names the check that could not run', async () => {
    // loadPriorAwolCounts used to return an empty map on a chunk error: a repeat-AWOL guard then looked like a first-timer.
    side.prior.mockRejectedValue(new Error('chunk failed'))
    side.due.mockRejectedValue(new Error('due failed'))
    const html = await render()
    expect(html).toContain('data-rows="1"')
    expect(html).toContain('data-failed="earlier AWOL cases|who is due this week"')
  })

  it('a failed settings read still shows the list and names the alert thresholds, saying the default day counts are in use', async () => {
    // getAwolSettings now throws on a read error; uncaught, that would take the whole Active list down for a missing day-count.
    settingsRead.fail = true
    const html = await render()
    expect(html).toContain('data-rows="1"')
    expect(html).toContain('data-failed="alert thresholds (returned-letter and no-result flags use the default day counts until this loads)"')
  })

  it('with every side read healthy no check is named', async () => {
    expect(await render()).toContain('data-failed=""')
  })
})
