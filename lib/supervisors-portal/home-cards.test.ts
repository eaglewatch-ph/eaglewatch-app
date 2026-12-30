import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('server-only', () => ({}))

// Every table and RPC answers from `world`; anything not named there is an empty, successful read. The audit,
// out-guard, document and streak readers are the real ones, so a reader that swallows its error fails here.
type Result = { data?: unknown; count?: number | null; error: { message: string } | null }
const m = vi.hoisted(() => ({
  world: {} as Record<string, unknown>,
  loadList: vi.fn(),
  listDar: vi.fn(),
  requests: vi.fn(),
  board: vi.fn(),
  blocks: vi.fn(),
}))
const read = (name: string) => (m.world[name] ?? { data: [], count: 0, error: null }) as Result
function query(name: string) {
  const q: unknown = new Proxy({}, {
    get: (_t, p) => p === 'then'
      ? (res: (r: Result) => unknown, rej: (e: unknown) => unknown) => Promise.resolve(read(name)).then(res, rej)
      : () => q,
  })
  return q
}
const client = { from: query, rpc: async (name: string) => read(name) }
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => client }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => client }))
vi.mock('@/lib/accessibility/address-check/supervisor-loader', () => ({
  loadSupervisorAddressList: (...a: unknown[]) => m.loadList(...a),
  SUPERVISOR_LIST_UNAVAILABLE: 'unavailable',
}))
vi.mock('@/lib/dar/list-dar-rows', async (orig) => {
  const real = await orig<typeof import('@/lib/dar/list-dar-rows')>()
  return { ...real, listDarRows: (f: Parameters<typeof real.listDarRows>[0]) => m.listDar(f, real.listDarRows) }
})
vi.mock('@/lib/guard-requests/queries', () => ({ getRequestsForSupervisor: (...a: unknown[]) => m.requests(...a) }))
vi.mock('@/lib/supervisors-portal/sites-board', () => ({ getSupervisorSitesBoard: (...a: unknown[]) => m.board(...a) }))
vi.mock('@/lib/deviations/compute-blocks', () => ({ computeDeviationBlocks: (...a: unknown[]) => m.blocks(...a) }))
vi.mock('@/lib/datetime/request-now', () => ({ getRequestTodayPHT: () => '2027-01-24' }))

import { addressesHref, getTodoRows, type TodoKey } from './home-cards'

const ALL: TodoKey[] = ['dar', 'requests', 'awol', 'returns', 'audits', 'expired', 'documents', 'addresses', 'sites', 'hours', 'streaks']
const actor = { userId: 'u1', previewEmployeeId: null }
const waiting = (waitingCount: number) => ({ ok: true, rows: [], liveSince: null, waitingCount })
const failed = { data: null, count: null, error: { message: 'read failed' } }

/** Every read behind every row fails. The DAR list is the real reader, failing on its store read. */
function breakEverything() {
  for (const name of ['detachments', 'guard_requests', 'employees', 'v_overdue_movements', 'dar_supervisor_coverage',
    'employee_document_records', 'get_current_duty_streaks']) m.world[name] = failed
  m.listDar.mockImplementation((f, real) => real(f))
  m.loadList.mockResolvedValue({ error: 'unavailable' })
  m.board.mockRejectedValue(new Error('board down'))
  m.blocks.mockRejectedValue(new Error('hours down'))
}

beforeEach(() => {
  m.world = {}
  m.loadList.mockReset().mockResolvedValue(waiting(0))
  m.listDar.mockReset().mockResolvedValue([])
  m.requests.mockReset().mockResolvedValue([])
  m.board.mockReset().mockResolvedValue({ sites: [], understaffedCount: 0, total: 0 })
  m.blocks.mockReset().mockResolvedValue({ blocks: [] })
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

const byKey = async (...args: Parameters<typeof getTodoRows>) =>
  Object.fromEntries((await getTodoRows(...args)).map((r) => [r.key, r]))

describe('Dashboard to-do rows', () => {
  it('has no row for a check that found nothing', async () => {
    expect(await getTodoRows(['dA'], { employeeId: 'e1', addressActor: actor })).toEqual([])
  })

  it('a failed read gets its own "Could not check" row, never an empty list that says nothing needs you', async () => {
    breakEverything()
    const rows = await getTodoRows(['dA'], { employeeId: 'e1', addressActor: actor })
    expect(rows.map((r) => r.key).sort()).toEqual([...ALL].sort())
    for (const r of rows) expect(r.text).toMatch(/^Could not check /)
  })

  // Failure caught: expired papers left out of the list, so it says nothing needs you while the 201 Files badge is red.
  it('counts guards with an expired document, not documents, as an urgent row', async () => {
    m.world.employee_document_records = {
      data: [
        { employee_id: 'g1', expiry_date: '2027-01-23' }, { employee_id: 'g1', expiry_date: '2026-05-01' },
        { employee_id: 'g2', expiry_date: '2026-12-31' }, { employee_id: 'g3', expiry_date: '2027-01-24' },
      ],
      error: null,
    }
    expect((await byKey(['dA'])).expired).toMatchObject({ severity: 'danger', text: '2 guards have an expired 201 document' })
  })

  // Failure caught: a reply that never reached the server reads as nobody overdue, and the list says nothing needs you.
  it('an overdue count that comes back without a number is "Could not check"', async () => {
    m.world.v_overdue_movements = { count: null, error: null }
    expect((await byKey(['dA'])).returns).toMatchObject({ text: 'Could not check overdue returns' })
  })

  // Failure caught: the view holds one row per overdue movement, so one guard with two of them reads as two guards.
  it('words the overdue number as returns, not guards', async () => {
    m.world.v_overdue_movements = { count: 2, error: null }
    expect((await byKey(['dA'])).returns).toMatchObject({ severity: 'danger', text: '2 overdue returns' })
  })

  it('an address list that is not live or not the viewer\'s to see is no row', async () => {
    for (const answer of [{ notLive: true }, { error: 'You cannot see this list.' }]) {
      m.loadList.mockResolvedValue(answer)
      expect(await getTodoRows(['dA'], { addressActor: actor })).toEqual([])
    }
  })

  it('lists urgent rows first, with three detail lines and the rest counted', async () => {
    m.listDar.mockResolvedValue([
      ...['Alpha', 'Bravo', 'Charlie', 'Delta'].map((n) => ({
        detachment_name: n, dar_status: 'not_started', dmc_overdue: false, supervisor_warning: n === 'Alpha',
      })),
      { detachment_name: 'Echo', dar_status: 'submitted', dmc_overdue: true, supervisor_warning: false },
    ])
    m.world.guard_requests = { count: 5, error: null }
    m.requests.mockResolvedValue([
      { status: 'flagged', request_type: 'transfer', start_date: '2027-02-03', employees: { full_name: 'Juan Cruz' } },
      { status: 'approved', request_type: 'transfer', start_date: '2027-02-04', employees: { full_name: 'Ana Reyes' } },
    ])
    m.world.employees = { count: 1, error: null }
    const rows = await getTodoRows(['dA', 'dB'])
    expect(rows.map((r) => [r.key, r.severity])).toEqual([['awol', 'danger'], ['dar', 'warning'], ['requests', 'warning']])
    expect(rows[1]).toMatchObject({
      text: "Today's DAR is not filed at 4 sites",
      details: ['Alpha: Not started · needs covering supervisor', 'Bravo: Not started', 'Charlie: Not started'],
      more: 1,
    })
    // The number is the count of pending and flagged requests, not the length of the capped list.
    expect(rows[2]).toMatchObject({
      text: '5 guard requests are pending or flagged', details: ['Juan Cruz · Transfer · Feb 3 · Flagged'], more: 4,
    })
  })

  // Failure caught: a link that drops part of the header pick opens a page wider than what was counted, or asks to pick again.
  it('every link keeps the whole header scope, and a one-site scope is pre-picked', async () => {
    breakEverything()
    const headerScope = { dets: 'dA,dB', client: 'c1', sup: 'sup-1', view: 'officer-1' }
    const links = await byKey(['dA', 'dB'], { employeeId: 'e1', headerScope })
    const scope = '?dets=dA%2CdB&sup=sup-1&client=c1&view=officer-1'
    const tabs: Partial<Record<TodoKey, string>> = {
      dar: 'daily-reports', requests: 'movements-requests', awol: 'roster', returns: 'roster', audits: 'manhour-audits',
      documents: 'expiring-files', sites: 'roster', hours: 'manhour-deviation', streaks: 'roster',
    }
    for (const [key, tab] of Object.entries(tabs)) {
      expect(links[key as TodoKey].href).toBe(`/dashboard/supervisors-portal/${tab}${scope}`)
    }
    expect(links.expired.href).toBe(`/dashboard/supervisors-portal/expiring-files${scope}&tab=expired`)
    expect((await byKey(['dA'])).requests.href).toBe('/dashboard/supervisors-portal/movements-requests?det=dA')
  })
})

describe('"Addresses to confirm" row', () => {
  beforeEach(() => { m.loadList.mockResolvedValue(waiting(1)) })

  it('with a detachment picked, counts only that detachment and the link keeps the pick (supervisor of A and B picks A)', async () => {
    const rows = await byKey(['dA'], { addressActor: { ...actor, selectedDetId: 'dA' } })
    expect(m.loadList).toHaveBeenCalledWith(expect.anything(), 'u1', 'count', null, { detachmentIds: ['dA'] })
    expect(rows.addresses.href).toBe('/dashboard/supervisors-portal/addresses?det=dA')
  })

  it('with no pick the count is the whole supervisor (null) and the link has no det, exactly as before', async () => {
    const rows = await byKey(['dA', 'dB'], { addressActor: actor })
    expect(m.loadList).toHaveBeenCalledWith(expect.anything(), 'u1', 'count', null, { detachmentIds: null })
    expect(rows.addresses.href).toBe('/dashboard/supervisors-portal/addresses')
  })

  it('an admin previewing a supervisor keeps both the pick and the supervisor in the link, URL-encoded', () => {
    expect(addressesHref({ userId: 'u1', previewEmployeeId: 'sup 1&x', selectedDetId: 'd/1' }))
      .toBe('/dashboard/supervisors-portal/addresses?det=d%2F1&sup=sup%201%26x')
    expect(addressesHref({ userId: 'u1', previewEmployeeId: 'sup-1' })).toBe('/dashboard/supervisors-portal/addresses?sup=sup-1')
  })
})
