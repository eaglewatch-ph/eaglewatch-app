import { describe, it, expect, vi, beforeEach } from 'vitest'

const loadEmployeePii = vi.fn()
vi.mock('@/lib/employees/pii-lookup', () => ({
  loadEmployeePii: (...args: unknown[]) => loadEmployeePii(...args),
}))

// The server's client, faked apart from the login's: the only one that answers the site phone, and only for the id asked for.
const server = vi.hoisted(() => ({ read: vi.fn() }))
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({
    from(table: string) {
      const filters: Record<string, unknown> = {}
      const q: Record<string, unknown> = {}
      q.select = () => q
      q.eq = (column: string, value: unknown) => { filters[column] = value; return q }
      q.maybeSingle = async () => server.read(table, filters)
      return q
    },
  }),
}))

import { getGuardWhereToReport } from '../where-to-report'

const SITE_PHONES: Record<string, string> = { 'det-1': '+639000000001', 'det-2': '+639000000002' }

/** Every select() argument, by table, so a test can pin the columns the picker filters on. */
const selects: { table: string; columns: string }[] = []

type SupRow = { position: string; employees: { id: string; full_name: string; status: string; is_placeholder: boolean } | null }

/** The login's client: it has no grant on the site's contact columns, so asking for one is an error. */
function fakeSupabase(sups: SupRow[], siteId = 'det-1') {
  const emp = {
    shift: 'DS',
    detachment_id: siteId,
    detachments: { id: siteId, name: 'Test Site', address_1: '1 Test St', address_2: null, city: 'Testville', latitude: 14.5, longitude: 121 },
  }
  return {
    from(table: string) {
      const q: Record<string, unknown> = {}
      let refused = table === 'detachments'
      q.select = (columns: string) => { selects.push({ table, columns }); refused ||= columns.includes('contact_number'); return q }
      q.eq = () => q
      q.maybeSingle = async () => (refused ? { data: null, error: { message: 'permission denied' } } : { data: emp })
      q.in = async () => ({ data: table === 'detachment_supervisors' ? sups : [] })
      return q
    },
  }
}

const row = (id: string, position: string, status = 'on_duty', is_placeholder = false): SupRow => ({
  position,
  employees: { id, full_name: `Name ${id}`, status, is_placeholder },
})

beforeEach(() => {
  selects.length = 0
  loadEmployeePii.mockReset()
  loadEmployeePii.mockImplementation(async (ids: string[]) => new Map(ids.map((id) => [id, { contact_number: '+639001234567' }])))
  server.read.mockReset()
  server.read.mockImplementation(async (table: string, filters: { id?: string }) => {
    const phone = table === 'detachments' ? SITE_PHONES[filters.id ?? ''] : undefined
    return { data: phone ? { contact_number: phone } : null, error: null, status: 200 }
  })
})

describe('getGuardWhereToReport supervisor pick', () => {
  it('selects the status and is_placeholder columns the inactive/placeholder filter reads', async () => {
    await getGuardWhereToReport(fakeSupabase([row('s2', 'Supervisor')]), 'g1')
    const sup = selects.find((x) => x.table === 'detachment_supervisors')
    expect(sup, 'detachment_supervisors was never selected').toBeDefined()
    expect(sup!.columns).toMatch(/\bstatus\b/)
    expect(sup!.columns).toMatch(/\bis_placeholder\b/)
  })

  it('returns the picked supervisor id and prefers the highest rank', async () => {
    const w = await getGuardWhereToReport(fakeSupabase([row('s2', 'Supervisor'), row('c1', 'Detachment Commander')]), 'g1')
    expect(w.supervisorEmployeeId).toBe('c1')
    expect(w.supervisorName).toBe('Name c1')
  })

  it('never picks an inactive employee', async () => {
    const w = await getGuardWhereToReport(
      fakeSupabase([row('c1', 'Detachment Commander', 'resigned'), row('s2', 'Supervisor', 'awol_permanent'), row('s3', 'Supervisor Reliever')]),
      'g1',
    )
    expect(w.supervisorEmployeeId).toBe('s3')
  })

  it('never picks a placeholder employee', async () => {
    const w = await getGuardWhereToReport(
      fakeSupabase([row('c1', 'Detachment Commander', 'on_duty', true), row('s2', 'Supervisor')]),
      'g1',
    )
    expect(w.supervisorEmployeeId).toBe('s2')
  })

  it('has no supervisor when only inactive or placeholder rows exist', async () => {
    const w = await getGuardWhereToReport(fakeSupabase([row('c1', 'Detachment Commander', 'dismissed'), row('s2', 'Supervisor', 'on_duty', true)]), 'g1')
    expect(w.supervisorEmployeeId).toBeNull()
    expect(w.supervisorName).toBeNull()
    expect(w.supervisorPhone).toBeNull()
    expect(loadEmployeePii).not.toHaveBeenCalled()
  })
})

describe('getGuardWhereToReport pii gate', () => {
  it('defaults to the guard home gate text', async () => {
    await getGuardWhereToReport(fakeSupabase([row('c1', 'Detachment Commander')]), 'g1')
    expect(loadEmployeePii.mock.calls[0][2]).toContain('guard viewing their own home')
  })

  it('records the caller-supplied gate', async () => {
    await getGuardWhereToReport(fakeSupabase([row('c1', 'Detachment Commander')]), 'g1', 'the guide page gated this')
    expect(loadEmployeePii.mock.calls[0][2]).toBe('the guide page gated this')
  })
})

describe('getGuardWhereToReport site phone', () => {
  // Catches: the card shows another site's number, or none, because the server read is not filtered by the site the login's read returned.
  it('is the phone of the site the login read returned', async () => {
    const w = await getGuardWhereToReport(fakeSupabase([], 'det-2'), 'g1')
    expect(w.detachmentPhone).toBe(SITE_PHONES['det-2'])
  })

  // Catches: one failed phone read blanks the whole card, so the guard loses the site name, address, map and supervisor too.
  it('a failed read keeps the rest of the card, with no site phone', async () => {
    server.read.mockResolvedValue({ data: null, error: { message: 'x' }, status: 500 })
    vi.spyOn(console, 'error').mockImplementationOnce(() => {})
    const w = await getGuardWhereToReport(fakeSupabase([row('c1', 'Detachment Commander')]), 'g1')
    expect(w).toMatchObject({
      detachmentId: 'det-1',
      detachmentName: 'Test Site',
      address: '1 Test St, Testville',
      mapHref: 'https://www.google.com/maps/search/?api=1&query=14.5,121',
      supervisorName: 'Name c1',
      supervisorPhone: '+639001234567',
      detachmentPhone: null,
    })
  })

  // Catches: a strict caller (the offline copy) saves a thinner card over a complete one after a failed or unanswered read.
  it.each([
    ['errors', { data: null, error: { message: 'x' }, status: 500 }],
    ['gets no response (status 0)', { data: null, error: null, status: 0 }],
  ])('strict: throws when the read %s', async (_label, answer) => {
    server.read.mockResolvedValue(answer)
    await expect(getGuardWhereToReport(fakeSupabase([]), 'g1', 'gate', { strict: true })).rejects.toThrow('where-to-report read failed')
  })
})
