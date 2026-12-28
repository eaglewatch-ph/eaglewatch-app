import { renderToStaticMarkup } from 'react-dom/server'
import { beforeEach, describe, expect, it, vi } from 'vitest'

// The Review page's reads: the candidate list itself, then side checks (attendance RPC, earlier cases, DMCs, back-to-duty
// requests). The page is rendered to static markup WITH the real client, so what a reader sees is what is asserted.
const reads = vi.hoisted(() => ({
  cases: { data: [] as unknown[] | null, error: null as unknown, status: 200 },
  rpc: { data: [] as unknown[] | null, error: null as unknown, status: 200 },
}))
// The DMC status read of a held case: `session` is what the SESSION client gets (RLS leaves an admin barred from manhour-dmc nothing, #3175),
// `admin` what the service role gets.
const dmcReads = vi.hoisted(() => ({ session: [] as unknown[], admin: [] as unknown[] }))
const ok = (data: unknown[]) => Promise.resolve({ data, error: null, status: 200 })
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => {
    const q: Record<string, unknown> = {}
    for (const m of ['from', 'select', 'eq']) q[m] = () => q
    q.in = () => ok(dmcReads.admin)
    return q
  },
}))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => {
    const q: Record<string, unknown> = {}
    let table = ''
    for (const m of ['select', 'is', 'eq']) q[m] = () => q
    q.from = (t: string) => { table = t; return q }
    q.in = () => table === 'detachments' ? ok([{ id: 'd1', batch_id: 'b1' }])
      : table === 'payroll_periods' ? ok([{ batch_id: 'b1', period_code: 'P1', start_date: '2026-09-16', end_date: '2026-09-30' }])
      : table === 'dmc_documents' ? ok(dmcReads.session)
      : q
    q.not = () => Promise.resolve({ data: [], error: null }) // today's inline earlier-cases read; the new page uses loadPriorAwolCounts
    q.order = () => Promise.resolve(reads.cases)
    q.rpc = () => Promise.resolve(reads.rpc)
    return q
  },
}))
vi.mock('@/lib/awol/repeat-awol', async (orig) => ({
  ...(await orig<typeof import('@/lib/awol/repeat-awol')>()),
  loadPriorAwolCounts: async () => new Map(),
}))
vi.mock('@/lib/movements/links', async (orig) => ({
  ...(await orig<typeof import('@/lib/movements/links')>()),
  getPendingRbtdsForGuards: async () => new Map(),
}))
vi.mock('@/lib/awol/links', () => ({ getAwolTabHintForGuard: async () => null }))
vi.mock('@/lib/employees/pii-lookup', () => ({ loadEmployeePii: async () => new Map() }))
const settingsRead = vi.hoisted(() => ({ fail: false }))
vi.mock('@/lib/awol/settings', () => ({
  getAwolSettings: async () => { if (settingsRead.fail) throw new Error('settings read failed'); return { dmcGatePolicy: 'strict' } },
}))
vi.mock('@/lib/datetime/request-now', () => ({ getRequestTodayPHT: () => '2026-10-09' }))
vi.mock('@/lib/admin-rbac/access', () => ({ getAdminAccess: async () => ({}), canEditSection: () => true }))
vi.mock('@/lib/ui/safe-refresh', () => ({ useSafeRefresh: () => async () => {}, noteServerReached: () => false }))
// The CSV button reads the router hooks, which need an app router that a static render does not have.
vi.mock('next/navigation', async (orig) => ({
  ...(await orig<typeof import('next/navigation')>()),
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
  usePathname: () => '/',
  useSearchParams: () => new URLSearchParams(),
}))
vi.mock('../AwolNewItemsBanner', () => ({ AwolNewItemsBanner: () => null }))
vi.mock('../actions', () => ({
  confirmAwolCase: vi.fn(), dismissAwolCandidate: vi.fn(), bulkConfirmAwolCases: vi.fn(), bulkDismissAwolCandidates: vi.fn(),
}))

import Page from '../page'

const render = async () => renderToStaticMarkup(await Page({ searchParams: Promise.resolve({}) }))
const oneCase = {
  id: 'c1', employee_id: 'e1', detachment_id: 'd1', last_duty_date: '2026-09-30', created_at: '2026-10-01T00:00:00Z',
  hold_state: 'eligible', detection_reason: 'no_show', period_code: null,
  employees: { full_name: 'Guard One', guard_code: 'G1', status: 'awol_unverified' }, detachments: { name: 'Alpha' },
}

describe('AWOL Review page reads', () => {
  beforeEach(() => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    reads.cases = { data: [oneCase], error: null, status: 200 }
    reads.rpc = { data: [], error: null, status: 200 }
    settingsRead.fail = false
    dmcReads.session = []
    dmcReads.admin = []
  })

  it('a failed candidate read says "Couldn\'t load the AWOL candidates" with Retry, never the empty queue', async () => {
    // A read error printed as "No candidates right now" tells the reviewer nobody is waiting.
    reads.cases = { data: null, error: { message: 'boom' }, status: 500 }
    const html = await render()
    expect(html).toContain('Couldn&#x27;t load the AWOL candidates')
    expect(html).toContain('Retry')
    expect(html).not.toMatch(/candidates right now/)
    expect(html).not.toContain('Guard One')
    expect(console.error).toHaveBeenCalledWith('[awol/review] candidates', expect.anything())
  })

  it('a candidate read that never reached the server (status 0, no error) is a failed read, not an empty queue', async () => {
    // supabase-js answers a dropped request as { data: null, error: null, status: 0 }; checking only `error` showed "No candidates right now".
    reads.cases = { data: null, error: null, status: 0 }
    const html = await render()
    expect(html).toContain('Couldn&#x27;t load the AWOL candidates')
    expect(html).not.toMatch(/candidates right now/)
  })

  it('an attendance RPC that never reached the server (status 0, no error) labels nobody "Never filed DTR"', async () => {
    reads.rpc = { data: null, error: null, status: 0 }
    const html = await render()
    expect(html).toContain('Guard One')
    expect(html).not.toContain('Never filed DTR')
    expect(html).toContain('attendance since the case opened')
  })

  it('a failed attendance check labels nobody "Never filed DTR", drops the attendance filter and names the check', async () => {
    // The RPC error used to fall through as "no DTR at all" for every guard, and a reviewer could confirm AWOL on that label.
    reads.rpc = { data: null, error: { message: 'rpc down' }, status: 500 }
    const html = await render()
    expect(html).toContain('Guard One')
    expect(html).not.toContain('Never filed DTR')
    expect(html).not.toContain('Filter candidates by attendance')
    expect(html).toContain('attendance since the case opened')
  })

  it('a failed settings read still lists the candidates and names the DMC rule as the check that could not run', async () => {
    // getAwolSettings now throws on a read error; the DMC rule only picks which confirm buttons show, so the queue must survive it.
    settingsRead.fail = true
    const html = await render()
    expect(html).toContain('Guard One')
    expect(html).toContain('DMC rule')
  })

  it('with the attendance check healthy the label, the filter and no warning are there', async () => {
    const html = await render()
    expect(html).toContain('Never filed DTR')
    expect(html).toContain('Filter candidates by attendance')
    expect(html).not.toContain('Couldn&#x27;t check')
  })

  // Catches (#3175): the DMC status read going back to the session client. dmc_documents' SELECT policy now follows the manhour-dmc VIEW right,
  // so an admin barred from that section (but allowed to work AWOL notices) gets no rows, and every period of a signed store reads as unsigned.
  it('the missing-DMC check reads dmc_documents with the service role, so a signed period is not listed as missing for an admin barred from manhour-dmc', async () => {
    reads.cases = { data: [{ ...oneCase, hold_state: 'dmc_hold' }], error: null, status: 200 }
    dmcReads.session = []
    dmcReads.admin = [{ detachment_id: 'd1', period_code: 'P1', signed_at: '2026-10-02T00:00:00Z', voided_at: null }]
    const html = await render()
    expect(html).toContain('Waiting for signed DMC')
    expect(html).not.toContain('Waiting for signed DMC: P1')
  })
})
