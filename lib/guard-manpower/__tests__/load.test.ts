import { describe, it, expect, vi } from 'vitest'
import { loadGuardManpower } from '../load'

// temp_out_guards is served by the service-role client only; every other table by the session client only.
const h = vi.hoisted(() => ({ admin: null as unknown }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => h.admin }))

// Synthetic fixtures only. A chainable fake that applies eq / in filters in memory and records every
// select() column list, so the test can prove which columns the guard path asks for.

type Row = Record<string, unknown>
type Fixture = Record<string, Row[]> & { __groups?: never }

const TODAY = '2026-11-17' // a Tuesday

const idof = (detachmentId: string): Row => ({
  id: `idof-${detachmentId}`, detachment_id: detachmentId, request_type: 'increase', post_type: 'permanent',
  shift: 'day', start_date: '2026-01-01', end_date: null, hours_per_day: 12, idof_number: null,
  sun_ds_count: 1, mon_ds_count: 1, tue_ds_count: 1, wed_ds_count: 1, thu_ds_count: 1, fri_ds_count: 1, sat_ds_count: 1,
  sun_ns_count: 0, mon_ns_count: 0, tue_ns_count: 0, wed_ns_count: 0, thu_ns_count: 0, fri_ns_count: 0, sat_ns_count: 0,
})

const det = (id: string, name: string, clientId: string, clientName: string): Row => ({
  id, name, status: 'operational', client_id: clientId, clients: { name: clientName }, sa_name_raw: null,
  duty_ds_start: '06:00', duty_ds_end: '18:00', duty_ns_start: null, duty_ns_end: null, shift_cutoff_time: null,
})

const MCD = 'c-mcd'
const PS = 'c-ps'
const GUARD = 'e-guard'
const PHONE = '0900-000-0199'

const slot = (detachmentId: string, n: number, name: string | null, employeeId: string | null = null): Row => ({
  id: `slot-${detachmentId}-${n}`, detachment_id: detachmentId, slot_number: n, guard_name: name, employee_id: employeeId,
  guard_phone: PHONE,
})

function makeFixture() {
  const tables: Fixture = {
    detachments: [
      det('m1', 'McD Alpha', MCD, 'McDonalds'),
      det('m2', 'McD Bravo', MCD, 'McDonalds'),
      det('m3', 'McD Charlie', MCD, 'McDonalds'),
      det('m4', 'McD Delta', MCD, 'McDonalds'),
      det('m5', 'McD Echo', MCD, 'McDonalds'),
      det('p1', 'PS Foxtrot', PS, 'Planet Sports'),
      det('p2', 'PS Golf', PS, 'Planet Sports'),
    ],
    branch_guard_slots: [
      slot('m1', 1, 'Guard One', GUARD), slot('m1', 2, 'Maria Santos', 'e-x'),
      slot('m2', 1, 'Pedro Reyes', 'e-y'),
      slot('m3', 1, 'Ben Area Guard', 'e-z'),
      slot('m4', 1, 'Lone Unassigned Guard', 'e-u1'),
      slot('m5', 1, 'Other Unassigned Guard', 'e-u2'),
      slot('p1', 1, 'PS Guard', 'e-p'),
      slot('p2', 1, 'PS Other', 'e-q'),
    ],
    idof_entries: ['m1', 'm2', 'm3', 'm4', 'm5', 'p1', 'p2'].map(idof),
    temp_out_guards: [
      { id: 't1', detachment_id: 'm2', guard_name: 'Temp Out In Area', guard_phone: PHONE, reason: 'Medical', start_date: '2026-11-10', end_date: '2026-11-20', detachments: { name: 'McD Bravo' } },
      { id: 't2', detachment_id: 'm3', guard_name: 'Temp Out Elsewhere', guard_phone: PHONE, reason: 'Leave', start_date: null, end_date: null, detachments: { name: 'McD Charlie' } },
    ],
    employees: [
      { id: 'e-ana', full_name: 'Ana Reyes' },
      { id: 'e-ben', full_name: 'Ben Cruz' },
    ],
  }
  const groups: Record<string, unknown> = {
    [MCD]: {
      branches: [
        { id: 'm1', name: 'McD Alpha', store_group: 1, status: 'operational', sa_key: 'e-ana', sa_name_raw: null },
        { id: 'm2', name: 'McD Bravo', store_group: 2, status: 'operational', sa_key: 'e-ana', sa_name_raw: null },
        { id: 'm3', name: 'McD Charlie', store_group: 3, status: 'operational', sa_key: 'e-ben', sa_name_raw: null },
        { id: 'm4', name: 'McD Delta', store_group: null, status: 'operational', sa_key: 'unassigned', sa_name_raw: null },
        { id: 'm5', name: 'McD Echo', store_group: null, status: 'operational', sa_key: 'unassigned', sa_name_raw: null },
      ],
      names: [{ store_group: 1, name: 'Iloilo' }],
      relievers: [],
    },
    [PS]: {
      branches: [
        { id: 'p1', name: 'PS Foxtrot', store_group: 7, status: 'operational', sa_key: 'e-ana', sa_name_raw: null },
        { id: 'p2', name: 'PS Golf', store_group: 7, status: 'operational', sa_key: 'e-ana', sa_name_raw: null },
      ],
      names: [],
      relievers: [],
    },
  }
  return { tables, groups }
}

function fakeSupabase(fx: ReturnType<typeof makeFixture>) {
  const selects: Array<{ table: string; cols: string }> = []
  const rpcs: string[] = []
  const adminIns: unknown[][] = []
  const clientFrom = (admin: boolean) => (table: string) => {
    if (admin !== (table === 'temp_out_guards')) throw new Error(`${table} read on the ${admin ? 'service-role' : 'session'} client`)
    let rows: Row[] = [...(fx.tables[table] ?? [])]
    const q: Record<string, unknown> = {
      select(cols: string) { selects.push({ table, cols }); return q },
      eq(col: string, v: unknown) { rows = rows.filter((r) => r[col] === v); return q },
      in(col: string, vals: unknown[]) {
        if (admin) adminIns.push([col, [...vals].sort()])
        rows = rows.filter((r) => vals.includes(r[col]))
        return q
      },
      order() { return q },
      range(a: number, b: number) { return Promise.resolve({ data: rows.slice(a, b + 1), error: null, status: 200 }) },
      then(res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) {
        return Promise.resolve({ data: rows, error: null, status: 200 }).then(res, rej)
      },
    }
    return q
  }
  const rpc = (fn: string, args: { p_client_id: string }) => {
    rpcs.push(`${fn}:${args.p_client_id}`)
    return Promise.resolve({ data: fx.groups[args.p_client_id], error: null })
  }
  h.admin = { from: clientFrom(true) }
  return { client: { from: clientFrom(false), rpc }, selects, rpcs, adminIns }
}

const run = async (guardSlotDetachments: string[], mutate?: (fx: ReturnType<typeof makeFixture>) => void) => {
  const fx = makeFixture()
  // The guard's own slot rows: re-point the fixture's guard (e-guard) at exactly these detachments.
  fx.tables.branch_guard_slots = fx.tables.branch_guard_slots.filter((s) => s.employee_id !== GUARD)
  for (const d of guardSlotDetachments) fx.tables.branch_guard_slots.push(slot(d, 4, 'Guard One', GUARD))
  mutate?.(fx)
  const fake = fakeSupabase(fx)
  const data = await loadGuardManpower(fake.client, { employeeId: GUARD, today: TODAY })
  return { data, ...fake }
}

const storeNames = (c: { sas: Array<{ buckets: Array<{ branches: Array<{ name: string }> }> }> }) =>
  c.sas.flatMap((sa) => sa.buckets.flatMap((b) => b.branches.map((x) => x.name))).sort()

describe('loadGuardManpower', () => {
  it('shows only the stores under the guard\'s own SA, never another SA\'s', async () => {
    const { data } = await run(['m1'])
    expect(data.hasAssignment).toBe(true)
    expect(data.clients).toHaveLength(1)
    const mcd = data.clients[0]
    expect(mcd.client).toBe('McDonalds')
    expect(mcd.sas.map((s) => s.saLabel)).toEqual(['Ana Reyes'])
    expect(storeNames(mcd)).toEqual(['McD Alpha', 'McD Bravo'])
  })

  it('sees both SAs when slotted under two', async () => {
    const { data } = await run(['m1', 'm3'])
    const mcd = data.clients[0]
    expect(mcd.sas.map((s) => s.saLabel).sort()).toEqual(['Ana Reyes', 'Ben Cruz'])
    expect(storeNames(mcd)).toEqual(['McD Alpha', 'McD Bravo', 'McD Charlie'])
  })

  it('shows one block per client the guard has a slot in', async () => {
    const { data } = await run(['m1', 'p1'])
    expect(data.clients.map((c) => c.client)).toEqual(['McDonalds', 'Planet Sports'])
    expect(storeNames(data.clients[1])).toEqual(['PS Foxtrot', 'PS Golf'])
  })

  it('an unassigned-SA store shows only the guard\'s own store', async () => {
    const { data } = await run(['m4'])
    const mcd = data.clients[0]
    expect(storeNames(mcd)).toEqual(['McD Delta'])
  })

  it('a guard with no slot gets an empty, unassigned result and no area reads', async () => {
    const { data, selects, rpcs } = await run([])
    expect(data).toEqual({ hasAssignment: false, groupsUnavailable: false, clients: [] })
    expect(rpcs).toEqual([])
    expect(selects.some((s) => s.table === 'idof_entries')).toBe(false)
  })

  it('never selects guard_phone and never carries a phone number into the result', async () => {
    const { data, selects } = await run(['m1'])
    for (const s of selects) expect(s.cols).not.toMatch(/guard_phone|phone|\*/)
    expect(JSON.stringify(data)).not.toContain(PHONE)
    expect(JSON.stringify(data)).not.toContain('guard_phone')
  })

  it('lists temp-out guards of the area only (name, dates; never the admin-entered reason: R1-F3)', async () => {
    const { data, selects } = await run(['m1'])
    const mcd = data.clients[0]
    expect(mcd.tempOuts).toEqual([
      { id: 't1', guardName: 'Temp Out In Area', branchName: 'McD Bravo', startDate: '2026-11-10', endDate: '2026-11-20' },
    ])
    expect(mcd.stats.tempOut).toBe(1)
    // the reason (free text: medical, leave...) is not read and not in the payload a guard receives
    for (const s of selects.filter((x) => x.table === 'temp_out_guards')) expect(s.cols).not.toMatch(/reason/)
    expect(JSON.stringify(data)).not.toMatch(/Medical|Leave|reason/)
  })

  // Catches: the temp-out lines going empty for a guard, or the service-role read reaching stores outside the guard's area.
  it('reads temp-out lines with the service role, for the stores in the guard\'s area only', async () => {
    const { adminIns } = await run(['m1'])
    expect(adminIns).toEqual([['detachment_id', ['m1', 'm2']]])
  })

  it('marks the guard\'s own slot and counts filled vs required', async () => {
    const { data } = await run(['m1'])
    const alpha = data.clients[0].sas[0].buckets.flatMap((b) => b.branches).find((b) => b.name === 'McD Alpha')!
    expect(alpha.required).toBe(1)
    expect(alpha.filled).toBe(2) // slot 2 and the guard's own slot 4
    expect(alpha.slots.find((s) => s.slot === 4)).toMatchObject({ name: 'Guard One', isMe: true })
    expect(alpha.slots.find((s) => s.slot === 2)).toMatchObject({ name: 'Maria Santos', isMe: false })
  })

  // Catches (#2336): a saved-count store (no permanent IDOF) showing 1 required for saved 2 + a live +1, or no row at all.
  it('a saved-count store with ds=2 and a live +1 is listed and requires 3', async () => {
    const { data } = await run(['m1'], (fx) => {
      fx.tables.detachments = fx.tables.detachments.map((d) => (d.id === 'm1' ? { ...d, ds_count: 2, ns_count: 0 } : d))
      fx.tables.idof_entries = fx.tables.idof_entries.filter((r) => r.detachment_id !== 'm1')
      fx.tables.idof_entries.push({ ...idof('m1'), id: 'aug-m1', post_type: 'temporary', start_date: '2026-11-01', end_date: '2026-11-30' })
    })
    const alpha = data.clients[0].sas[0].buckets.flatMap((b) => b.branches).find((b) => b.name === 'McD Alpha')!
    expect(alpha.required).toBe(3)
  })

  // Catches: a terminated store with stale saved counts reviving on the guard's manpower page.
  it('a terminated saved-count store is not listed', async () => {
    const { data } = await run(['m1'], (fx) => {
      fx.tables.detachments = fx.tables.detachments.map((d) => (d.id === 'm2' ? { ...d, status: 'terminated', ds_count: 2, ns_count: 0 } : d))
      fx.tables.idof_entries = fx.tables.idof_entries.filter((r) => r.detachment_id !== 'm2')
    })
    expect(storeNames(data.clients[0])).toEqual(['McD Alpha'])
  })

  it('a slot ROW the viewer cannot see a name or phone for still counts as filled and is labelled (no name)', async () => {
    // Migration B left phone-only slots: guard_name NULL, employee_id NULL, number in the (closed) phone column.
    const { data } = await run(['m1'], (fx) => {
      fx.tables.branch_guard_slots.push(slot('m1', 3, null, null), slot('m3', 5, null, null))
      fx.tables.temp_out_guards.push({ id: 't3', detachment_id: 'm2', guard_name: null, guard_phone: PHONE, reason: 'x', start_date: null, end_date: null })
    })
    const mcd = data.clients[0]
    const alpha = mcd.sas[0].buckets.flatMap((b) => b.branches).find((b) => b.name === 'McD Alpha')!
    expect(alpha.slots.find((s) => s.slot === 3)).toMatchObject({ name: null, filled: true })
    expect(alpha.filled).toBe(3) // slots 2, 3 and the guard's own slot 4
    expect(mcd.tempOuts.find((t) => t.id === 't3')).toMatchObject({ guardName: null })
    expect(mcd.sas[0].buckets.flatMap((b) => b.branches).find((b) => b.name === 'McD Bravo')!.filled).toBe(1)
  })

  it('falls back to the guard\'s own stores when the group snapshot cannot load', async () => {
    const fx = makeFixture()
    fx.tables.branch_guard_slots = fx.tables.branch_guard_slots.filter((s) => s.employee_id !== GUARD)
    fx.tables.branch_guard_slots.push(slot('m1', 4, 'Guard One', GUARD))
    const fake = fakeSupabase(fx)
    const client = { ...fake.client, rpc: () => Promise.resolve({ data: null, error: { message: 'boom' } }) }
    const data = await loadGuardManpower(client, { employeeId: GUARD, today: TODAY })
    expect(data.groupsUnavailable).toBe(true)
    expect(storeNames(data.clients[0])).toEqual(['McD Alpha'])
  })
})
