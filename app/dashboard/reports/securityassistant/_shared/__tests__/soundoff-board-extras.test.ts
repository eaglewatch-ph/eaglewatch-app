import { describe, it, expect, vi } from 'vitest'
import { loadBoardExtras, type BoardExtrasArgs } from '../soundoff-board-extras'

// Every read and RPC is a chainable, awaitable builder answering from `answers` by table / function name.
function client(answers: Record<string, unknown[] | 'fail'>) {
  const builder = (name: string): unknown => {
    const proxy: unknown = new Proxy({}, {
      get: (_t, prop) => (prop === 'then'
        ? (res: (v: unknown) => unknown) => res(answers[name] === 'fail'
          ? { data: null, error: { message: 'boom' }, status: 500 }
          : { data: answers[name] ?? [], error: null, status: 200 })
        : () => proxy),
    })
    return proxy
  }
  return { from: builder, rpc: builder }
}

const duty = (guardId: string, startId: string, workDate = '2026-10-07') => ({ guardId, startId, endId: null, workDate })
const view = (status: string, duties: unknown[] = []) => ({ status, duties })
const store = (over: Record<string, unknown> = {}) => ({
  id: 'd1', lastNight: null, dsShift: view('on_duty', [duty('g1', 's1'), duty('g2', 's2')]), nsShift: view('due'), ...over,
})
const run = (answers: Record<string, unknown[] | 'fail'>, det = store(), viewing = 'today') => loadBoardExtras({
  supabase: client(answers) as never,
  data: { dateValue: '2026-10-07', viewing, saSections: [{ groups: [{ detachments: [det] }] }] } as unknown as BoardExtrasArgs['data'],
})
const required = [{ detachment_id: 'd1', since: '2026-01-01' }]

describe('loadBoardExtras — UIR marks', () => {
  it('counts 0 only where the database says 0: a guard-day with no row stays unknown', async () => {
    const out = await run({ uir_guard_day_counts: [{ guard_id: 'g1', duty_date: '2026-10-07', uir_count: 0 }], uir_required_since_map: required })
    expect(out.uirMarks.s1).toEqual({ date: '2026-10-07', count: 0, needed: 2, owed: true })
    expect(out.uirMarks.s2).toMatchObject({ count: null })
  })

  it('a store with no required date owes nothing', async () => {
    const out = await run({ uir_required_since_map: [{ detachment_id: 'd1', since: null }] })
    expect(out.uirMarks.s1.owed).toBe(false)
  })

  it('a failed read is "could not check", and never rejects', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const out = await run({ uir_guard_day_counts: 'fail', uir_required_since_map: 'fail', get_current_duty_streaks: 'fail' })
    expect(out.uirMarks.s1).toMatchObject({ count: null, owed: null })
    expect(out.streaks).toEqual({})
  })
})

describe('loadBoardExtras — the rest', () => {
  it('counts as "other" only the reports of guards with no line in that shift', async () => {
    const out = await run({}, store({ uirBy: { DS: ['g1', 'g9', null], NS: ['g1'], LAST: ['g9'] } }))
    expect(out.otherReports.d1).toEqual({ DS: 2, NS: 1 })
  })

  it('marks day 5 and 6 only, and nothing on another date', async () => {
    const rows = [5, 6, 7].map((n) => ({ guard_id: `g${n}`, current_duty_streak: n }))
    expect((await run({ get_current_duty_streaks: rows })).streaks).toEqual({ g5: 5, g6: 6 })
    expect((await run({ get_current_duty_streaks: rows }, store(), 'past')).streaks).toEqual({})
  })

  it('offers only guards with a readable number on a No Start, the last one on that shift first', async () => {
    const out = await run({
      branch_guard_slots: [1, 2, 3].map((n) => ({ detachment_id: 'd1', slot_number: n, guard_name: `Guard ${n}`, employee_id: `g${n}` })),
      branch_guard_slot_phones: [1, 2].map((n) => ({ detachment_id: 'd1', slot_number: n, guard_phone: `phone-${n}` })),
      guard_soundoffs: [{ guard_id: 'g2', detachment_id: 'd1', shift: 'DS', submitted_at: '2026-10-06T07:00:00+08:00' }],
    }, store({ dsShift: view('no_start') }))
    expect(out.callGuards['d1:DS'].map((g) => [g.guardId, g.lastWorkedThisShift])).toEqual([['g2', true], ['g1', false]])
  })
})

describe('loadBoardExtras — assigned guards for "File for a guard"', () => {
  const post = (n: number, guard: string | null, name: string | null = `Guard ${n}`) =>
    ({ detachment_id: 'd1', slot_number: n, guard_name: name, employee_id: guard, guard_phone: `phone-${n}` })
  const short = { ...view('partial_on_duty'), needsAction: true }

  // FAILS IF "File for a guard" on a past short shift opens without the store's guards, or the list carries a phone.
  it('gives a past short shift the store\'s linked guards in post order, once each, id and name only', async () => {
    const slots = [post(3, 'g3'), post(1, 'g1'), post(2, null), post(4, 'g4', null), post(5, 'g1')]
    const out = await run({ branch_guard_slots: slots }, store({ dsShift: short }), 'past')
    expect(out.assignedGuards).toStrictEqual({ d1: [{ guardId: 'g1', name: 'Guard 1' }, { guardId: 'g3', name: 'Guard 3' }] })
  })

  // FAILS IF a phone read that errors also empties the list of the store's own guards.
  it('still gives them when the phone read fails', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const out = await run({ branch_guard_slots: [post(1, 'g1')], branch_guard_slot_phones: 'fail' },
      store({ dsShift: { ...view('no_start'), needsAction: true } }))
    expect(out.callGuards).toEqual({})
    expect(out.assignedGuards).toEqual({ d1: [{ guardId: 'g1', name: 'Guard 1' }] })
  })

  // FAILS IF the board reads the posts of a store that shows no "File for a guard" button.
  it('has no entry for a store whose only problem is a missing End', async () => {
    const out = await run({ branch_guard_slots: [post(1, 'g1')] }, store({ dsShift: { ...view('no_end'), needsAction: true } }))
    expect(out.assignedGuards).toEqual({})
  })
})

describe('loadBoardExtras — reliever and open periods', () => {
  const data = { dateValue: '2026-10-07', viewing: 'today', saSections: [{ groups: [{ detachments: [store()], firstId: 'd1' }] }] } as unknown as BoardExtrasArgs['data']
  const load = (answers: Record<string, unknown[] | 'fail'>) => loadBoardExtras({ supabase: client(answers) as never, data, ownSiteIds: ['d1'] })

  // FAILS IF someone who sees part of a group reads "vacant" (or a name) off a store that does not hold the group's reliever.
  it('says nothing for a group whose reliever store is not on the page', async () => {
    const members = [{ id: 'd1', name: 'Store B' }, { id: 'd0', name: 'Store A' }]
    const of = async (relieverId: string | null) => (await loadBoardExtras({
      supabase: client({}) as never,
      data: { ...data, saSections: [{ groups: [{ group: { relieverId, members }, detachments: [store()] }] }] } as never,
    })).relievers
    expect(await of(null)).toEqual({})
    // The store the group names as its reliever's is read, first by name or not.
    expect(await of('d1')).toEqual({ d1: null })
    // Ungrouped: the SA's first store by name is out of sight, or not known at all.
    const ungrouped = async (firstId?: string) => (await loadBoardExtras({
      supabase: client({}) as never,
      data: { ...data, saSections: [{ groups: [{ group: null, detachments: [store()], firstId }] }] } as never,
    })).relievers
    expect(await ungrouped('d0')).toEqual({})
    expect(await ungrouped()).toEqual({})
  })

  // FAILS IF an unreadable reliever post reads as vacant, or an unreadable period lock reads as open.
  it('a filled post is named, an empty one is null, and a failed read says neither', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    expect((await load({ branch_guard_slots: [{ detachment_id: 'd1', guard_name: 'Guard Five' }] })).relievers).toEqual({ d1: 'Guard Five' })
    expect((await load({})).relievers).toEqual({ d1: null })
    const failed = await load({ branch_guard_slots: 'fail', detachments: 'fail' })
    expect(failed.relievers).toEqual({})
    expect(failed.openToFile).toEqual({ day: [], lastNight: [] })
  })
})
