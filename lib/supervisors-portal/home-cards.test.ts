import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('server-only', () => ({}))

// Every table and RPC answers from `world`; anything not named there is an empty, successful read. The audit,
// out-guard, document and streak readers are the real ones, so a reader that swallows its error fails here.
type Result = { data?: unknown; count?: number | null; error: { message: string } | null }
const m = vi.hoisted(() => ({
  world: {} as Record<string, unknown>,
  loadList: vi.fn(),
  listDar: vi.fn(),
  board: vi.fn(),
  blocks: vi.fn(),
}))
const read = (name: string) => (m.world[name] ?? { data: [], count: 0, error: null }) as Result
// .in() filters the rows that carry the column, so a reader that asks for the wrong sites or statuses shows it.
function query(name: string) {
  const filters: [string, unknown[]][] = []
  const answer = () => {
    const r = read(name)
    if (!Array.isArray(r.data)) return r
    return { ...r, data: r.data.filter((row) => filters.every(([col, vals]) => row[col] === undefined || vals.includes(row[col]))) }
  }
  const q: unknown = new Proxy({}, {
    get: (_t, p) => p === 'then'
      ? (res: (r: Result) => unknown, rej: (e: unknown) => unknown) => Promise.resolve(answer()).then(res, rej)
      : (...a: unknown[]) => { if (p === 'in') filters.push([a[0] as string, a[1] as unknown[]]); return q },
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
vi.mock('@/lib/supervisors-portal/sites-board', () => ({ getSupervisorSitesBoard: (...a: unknown[]) => m.board(...a) }))
vi.mock('@/lib/deviations/compute-blocks', () => ({ computeDeviationBlocks: (...a: unknown[]) => m.blocks(...a) }))
vi.mock('@/lib/datetime/request-now', () => ({ getRequestTodayPHT: () => '2027-01-24' }))

import { addressesHref, getTodoRows, type TodoKey } from './home-cards'

const ALL: TodoKey[] = ['dar', 'requests', 'awol', 'returns', 'audits', 'expired', 'documents', 'addresses', 'sites', 'hours', 'streaks']
const actor = { userId: 'u1', previewEmployeeId: null }
/** A signed-in supervisor of these detachments. */
const supervisorOf = (...ids: string[]) => ({
  isAdmin: false, isSupervisor: true, employeeId: 'e1', supervisors: [], detachmentIds: ids,
  detachments: ids.map((id) => ({ id, name: id, status: 'operational', clientId: null, clientName: null })),
})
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
  m.board.mockReset().mockResolvedValue({ sites: [], understaffedCount: 0, total: 0 })
  m.blocks.mockReset().mockResolvedValue({ blocks: [] })
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

const byKey = async (...args: Parameters<typeof getTodoRows>) =>
  Object.fromEntries((await getTodoRows(...args)).map((r) => [r.key, r]))

describe('Dashboard to-do rows', () => {
  it('has no row for a check that found nothing', async () => {
    expect(await getTodoRows(['dA'], { access: supervisorOf('dA'), addressActor: actor })).toEqual([])
  })

  it('a failed read gets its own "Could not check" row, never an empty list that says nothing needs you', async () => {
    breakEverything()
    const rows = await getTodoRows(['dA'], { access: supervisorOf('dA'), addressActor: actor })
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
    // The number and the lines come from one read, filtered to pending and flagged: closed requests cannot use up its limit.
    m.world.guard_requests = {
      count: 5, error: null,
      data: [
        { status: 'flagged', request_type: 'transfer', start_date: '2027-02-03', employees: { full_name: 'Juan Cruz' } },
        { status: 'approved', request_type: 'transfer', start_date: '2027-02-04', employees: { full_name: 'Ana Reyes' } },
      ],
    }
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
    const links = await byKey(['dA', 'dB'], { access: supervisorOf('dA', 'dB'), headerScope })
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

// Failure caught: the row counts an audit the linked Manhour Audits page does not list.
describe('"Audits to justify" row, with a site covered for someone else', () => {
  const coveredB = () => {
    m.world.dar_supervisor_coverage = { data: [{ detachment_id: 'dB', detachments: { client_id: null } }], error: null }
    m.world.biometric_violations = {
      data: [{ id: 'v1', detachment_id: 'dB', import_batch_id: 'i1', status: 'open', supervisor_response: null }], error: null,
    }
    m.world.biometric_import_batches = {
      data: [{ id: 'i1', detachment_id: 'dB', period_start: '2027-01-01', period_end: '2027-01-15', dar_reconciled_at: null }], error: null,
    }
    m.world.app_settings = { data: null, error: null }
  }

  it('with a detachment picked, leaves out the covered site the pick excludes', async () => {
    coveredB()
    const rows = await byKey(['dA'], { access: supervisorOf('dA'), headerScope: { det: 'dA' } })
    expect(rows.audits).toBeUndefined()
  })

  it('with no pick, counts the covered site and does not pre-pick the one assigned site over it', async () => {
    coveredB()
    const rows = await byKey(['dA'], { access: supervisorOf('dA') })
    expect(rows.audits).toMatchObject({
      text: '1 audit needs your justification', href: '/dashboard/supervisors-portal/manhour-audits',
    })
  })

  // Failure caught: the audits-only Dashboard running other checks, several of which read with the service role.
  it('asked for audits only, with no site of its own, counts the covered site and reads nothing else', async () => {
    coveredB()
    const rows = await getTodoRows([], { access: supervisorOf(), addressActor: actor, only: ['audits'] })
    expect(rows.map((r) => [r.key, r.text])).toEqual([['audits', '1 audit needs your justification']])
    for (const reader of [m.listDar, m.board, m.blocks, m.loadList]) expect(reader).not.toHaveBeenCalled()
  })
})

describe('"Addresses to confirm" row', () => {
  beforeEach(() => { m.loadList.mockResolvedValue(waiting(1)) })
  const countedFor = () => m.loadList.mock.calls[0][4]

  // Failure caught: an address waiting at a site left out of the pick is counted, and the link opens a wider list.
  it.each([
    ['one detachment', { det: 'dA' }, ['dA'], '?det=dA'],
    ['several detachments', { dets: 'dA,dB' }, ['dA', 'dB'], '?dets=dA%2CdB'],
    ['a client', { client: 'c1' }, ['dA'], '?client=c1'],
  ])('with %s picked, counts only the pick and the link keeps it', async (_name, headerScope, scopeIds, query) => {
    const rows = await byKey(scopeIds, { access: supervisorOf('dA', 'dB', 'dC'), addressActor: actor, headerScope })
    expect(countedFor()).toEqual({ detachmentIds: scopeIds })
    expect(rows.addresses.href).toBe(`/dashboard/supervisors-portal/addresses${query}`)
  })

  it('with no pick, or a pick covering every site, the count is the whole supervisor (null)', async () => {
    const access = supervisorOf('dA', 'dB')
    expect((await byKey(['dA', 'dB'], { access, addressActor: actor })).addresses.href).toBe('/dashboard/supervisors-portal/addresses')
    expect(countedFor()).toEqual({ detachmentIds: null })
    m.loadList.mockClear()
    await byKey(['dA', 'dB'], { access, addressActor: actor, headerScope: { dets: 'dA,dB' } })
    expect(countedFor()).toEqual({ detachmentIds: null })
  })

  it('an admin previewing a supervisor counts the pick within that supervisor, and the link keeps both', async () => {
    const access = { ...supervisorOf('dA', 'dB', 'dC'), isAdmin: true, supervisors: [{ id: 'sup 1&x', fullName: 'Preview', employeeType: 'sa', detachmentIds: ['dA', 'dB'] }] }
    const preview = { userId: 'u1', previewEmployeeId: 'sup 1&x' }
    const rows = await byKey(['dA'], { access, addressActor: preview, headerScope: { det: 'dA', sup: 'sup 1&x' } })
    expect(countedFor()).toEqual({ detachmentIds: ['dA'] })
    expect(rows.addresses.href).toBe('/dashboard/supervisors-portal/addresses?det=dA&sup=sup+1%26x')
    // A supervisor named only by ?view= reaches the addresses page as ?sup=.
    expect(addressesHref(preview, { view: 'sup 1&x' })).toBe('/dashboard/supervisors-portal/addresses?view=sup+1%26x&sup=sup+1%26x')
  })
})
