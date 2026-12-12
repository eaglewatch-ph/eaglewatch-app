import { describe, it, expect } from 'vitest'
import { getCoverageForDetachments, coverageFiguresOf } from '../coverage'
import type { PoolMemberRow } from '../pools'
import type { IdofEntry } from '@/types/master-lists'

const T = '2026-10-12'
const ALL_DAYS = [1, 1, 1, 1, 1, 1, 1]
const DS = ['sun_ds_count', 'mon_ds_count', 'tue_ds_count', 'wed_ds_count', 'thu_ds_count', 'fri_ds_count', 'sat_ds_count'] as const
const NS = ['sun_ns_count', 'mon_ns_count', 'tue_ns_count', 'wed_ns_count', 'thu_ns_count', 'fri_ns_count', 'sat_ns_count'] as const

type DetRow = PoolMemberRow & { is_main_office: boolean }
const det = (id: string, over: Partial<DetRow> = {}): DetRow => ({
  id, name: id, parent_detachment_id: null, status: 'operational', end_date: null, ds_count: null, ns_count: null, start_date: null, reliever_ratio: '4:1', is_main_office: false, ...over,
})
// A permanent day-shift line: `perDay` posts every weekday.
const line = (detachmentId: string, perDay: number): IdofEntry => {
  const row: Record<string, unknown> = {
    id: `idof-${detachmentId}-${perDay}`, detachment_id: detachmentId, post_type: 'permanent', request_type: 'increase',
    start_date: '2026-01-01', end_date: null,
  }
  DS.forEach((k, i) => { row[k] = ALL_DAYS[i] * perDay })
  NS.forEach((k) => { row[k] = 0 })
  return row as unknown as IdofEntry
}
type Emp = { id: string; detachment_id: string | null; employee_type: string; status: string }
const emps = (detachmentId: string, n: number, over: Partial<Emp> = {}): Emp[] =>
  Array.from({ length: n }, (_, i) => ({ id: `${detachmentId}-g${i}`, detachment_id: detachmentId, employee_type: 'guard', status: 'on_duty', ...over }))

type Tables = { detachments?: DetRow[]; idof_entries?: IdofEntry[]; employees?: Emp[]; v_overdue_movements?: Array<{ id: string; guard_id: string }> }

// Minimal PostgREST stand-in. Records every .in() so a test can prove which ids were read.
// Date / status filters (.lte, .or, .not) are no-ops: the fixture rows are already in range and active.
// `failOn` picks which read of `failTable` fails: the paged select chain (range), the single-row lookup (maybeSingle), or both.
function fakeDb(tables: Tables, failTable?: string, failOn: 'range' | 'maybeSingle' | 'both' = 'both') {
  const reads: Array<{ table: string; col: string; ids: string[] }> = []
  const db: any = {
    from(table: string) {
      let rows = ((tables as Record<string, unknown[]>)[table] ?? []) as Record<string, unknown>[]
      const q: any = {
        select: () => q,
        in(col: string, ids: string[]) { reads.push({ table, col, ids }); rows = rows.filter((r) => ids.includes(r[col] as string)); return q },
        eq(col: string, v: unknown) { rows = rows.filter((r) => r[col] === v); return q },
        // The date-filtered IDOF read (.lte start_date + .or end_date) drops rows not in force today, like PostgREST; the date-free
        // permanent-coverage read (loadPermanentCoverage: .eq post_type, no .lte/.or) keeps them.
        lte(col: string, v: string) { if (col === 'start_date') rows = rows.filter((r) => !r.start_date || (r.start_date as string) <= v); return q },
        or() { if (table === 'idof_entries') rows = rows.filter((r) => !r.end_date || (r.end_date as string) >= T); return q },
        not: () => q, order: () => q,
        range: (from: number, to: number) =>
          Promise.resolve(table === failTable && failOn !== 'maybeSingle' ? { data: null, error: { message: 'boom' } } : { data: rows.slice(from, to + 1), error: null }),
        maybeSingle: () =>
          Promise.resolve(table === failTable && failOn !== 'range' ? { data: null, error: { message: 'boom' } } : { data: rows[0] ?? null, error: null }),
      }
      return q
    },
  }
  return { db, reads }
}

const poolWorld = (): Tables => ({
  detachments: [det('M', { reliever_ratio: '4:1' }), det('S', { parent_detachment_id: 'M', reliever_ratio: '6:1' })],
  idof_entries: [line('M', 5), line('S', 3)],
  employees: [...emps('M', 6), ...emps('S', 2)],
})

describe('getCoverageForDetachments — a main with a sub', () => {
  it('the main is an own entry carrying the pooled figures at the main’s ratio', async () => {
    const { db } = fakeDb(poolWorld())
    const out = await getCoverageForDetachments(db, ['M', 'S'], T, { withRelievers: true })
    const m = out.get('M')!
    expect(m.kind).toBe('own')
    if (m.kind !== 'own') throw new Error('unreachable')
    expect(m).toMatchObject({ detachmentId: 'M', mainId: 'M', memberIds: ['M', 'S'], subIds: ['S'], authorized: 8, onDuty: 8, incoming: 0 })
    expect(m.relievers?.relieversNeeded).toBe(2) // 8 / 4 — the MAIN's ratio, not the sub's 6:1
    expect(m.atom?.k).toBe(4)
  })

  it('the sub is a pooled entry: its own display figures, plus the main’s pooled figures', async () => {
    const { db } = fakeDb(poolWorld())
    const s = (await getCoverageForDetachments(db, ['M', 'S'], T)).get('S')!
    expect(s).toMatchObject({
      kind: 'pooled', detachmentId: 'S', mainId: 'M', mainName: 'M',
      own: { authorized: 3, onDuty: 2, incoming: 0 }, pool: { authorized: 8, onDuty: 8 },
    })
  })

  it('without withRelievers, no relievers / atom are attached', async () => {
    const { db } = fakeDb(poolWorld())
    const m = (await getCoverageForDetachments(db, ['M'], T)).get('M')!
    expect(m.kind === 'own' && m.relievers).toBeFalsy()
    expect(m.kind === 'own' && m.atom).toBeFalsy()
  })

  it('coverageFiguresOf: own → itself, pooled → the pool figures', async () => {
    const { db } = fakeDb(poolWorld())
    const out = await getCoverageForDetachments(db, ['M', 'S'], T)
    expect(coverageFiguresOf(out.get('M')!).authorized).toBe(8)
    expect(coverageFiguresOf(out.get('S')!).authorized).toBe(8)
    expect(coverageFiguresOf(out.get('S')!).onDuty).toBe(8)
  })

  it('requesting only the sub still pools the main’s rows (counts), and returns no unrequested entry', async () => {
    const { db, reads } = fakeDb(poolWorld())
    const out = await getCoverageForDetachments(db, ['S'], T)
    const s = out.get('S')!
    expect(s.kind === 'pooled' && s.pool.authorized).toBe(8)
    expect([...out.keys()]).toEqual(['S'])
    expect(out.has('M')).toBe(false)
    // the main's idof + staff rows were read for counts
    expect(reads.some((r) => r.table === 'idof_entries' && r.ids.includes('M'))).toBe(true)
    expect(reads.some((r) => r.table === 'employees' && r.ids.includes('M'))).toBe(true)
  })

  it('a pool is built only from its own members’ rows (a second pool in the same call does not leak in)', async () => {
    const world = poolWorld()
    world.detachments!.push(det('X', { reliever_ratio: '6:1' }))
    world.idof_entries!.push(line('X', 4))
    world.employees!.push(...emps('X', 4))
    const out = await getCoverageForDetachments(fakeDb(world).db, ['M', 'S', 'X'], T)
    expect(out.get('M')).toMatchObject({ authorized: 8, onDuty: 8 })
    expect(out.get('X')).toMatchObject({ kind: 'own', authorized: 4, onDuty: 4, memberIds: ['X'] })
  })
})

describe('getCoverageForDetachments — the MAIN’s ratio applies to the whole pool (D2)', () => {
  const noMainRatio = (): Tables => ({
    detachments: [det('M', { reliever_ratio: null }), det('S', { parent_detachment_id: 'M', reliever_ratio: '6:1' })],
    idof_entries: [line('M', 5), line('S', 3)],
    employees: [...emps('M', 6), ...emps('S', 2)],
  })

  it('a main with no ratio gives k = null whichever member was requested (never the sub’s 6:1)', async () => {
    const viaS = (await getCoverageForDetachments(fakeDb(noMainRatio()).db, ['S'], T, { withRelievers: true })).get('S')!
    const viaM = (await getCoverageForDetachments(fakeDb(noMainRatio()).db, ['M'], T, { withRelievers: true })).get('M')!
    if (viaS.kind !== 'pooled' || viaM.kind !== 'own') throw new Error('unreachable')
    expect(viaS.pool.atom?.k).toBeNull()
    expect(viaS.pool.relievers?.relieversNeeded).toBe(0)
    expect(viaM.atom?.k).toBeNull()
    expect(viaS.pool).toEqual({ authorized: viaM.authorized, onDuty: viaM.onDuty, incoming: viaM.incoming, relievers: viaM.relievers, atom: viaM.atom })
  })
})

describe('getCoverageForDetachments — edge cases', () => {
  it('an empty sub (no lines, no staff) is a pooled entry with zero own figures and does not throw', async () => {
    const world: Tables = {
      detachments: [det('M'), det('E', { parent_detachment_id: 'M' })],
      idof_entries: [line('M', 4)],
      employees: emps('M', 4),
    }
    const e = (await getCoverageForDetachments(fakeDb(world).db, ['E'], T)).get('E')!
    expect(e.kind).toBe('pooled')
    if (e.kind !== 'pooled') throw new Error('unreachable')
    expect(e.own).toEqual({ authorized: 0, onDuty: 0, incoming: 0 })
    expect(e.pool.authorized).toBe(4)
  })

  it('an unlinked detachment: SA and office staff are not on duty; an IAO guard is incoming', async () => {
    const world: Tables = {
      detachments: [det('U'), det('HQ', { is_main_office: true })],
      idof_entries: [line('U', 2)],
      employees: [
        ...emps('U', 1),
        { id: 'sa1', detachment_id: 'U', employee_type: 'sa', status: 'on_duty' },
        { id: 'off1', detachment_id: 'U', employee_type: 'office', status: 'on_duty' },
        { id: 'iao1', detachment_id: 'U', employee_type: 'guard', status: 'issued_assignment_order' },
      ],
    }
    const u = (await getCoverageForDetachments(fakeDb(world).db, ['U'], T)).get('U')!
    expect(u).toMatchObject({ kind: 'own', authorized: 2, onDuty: 1, incoming: 1, memberIds: ['U'], subIds: [] })
  })

  it('an SA counts on duty only at the main office', async () => {
    const world: Tables = {
      detachments: [det('HQ', { is_main_office: true })],
      idof_entries: [],
      employees: [{ id: 'sa1', detachment_id: 'HQ', employee_type: 'sa', status: 'on_duty' }],
    }
    expect((await getCoverageForDetachments(fakeDb(world).db, ['HQ'], T)).get('HQ')).toMatchObject({ kind: 'own', onDuty: 1 })
  })

  it('a guard with an overdue movement is not on duty', async () => {
    const world = poolWorld()
    world.v_overdue_movements = [{ id: 'mv1', guard_id: 'M-g0' }]
    const m = (await getCoverageForDetachments(fakeDb(world).db, ['M', 'S'], T)).get('M')!
    expect(m).toMatchObject({ authorized: 8, onDuty: 7 })
  })

  it('a terminated requested id is an own entry over its own rows only', async () => {
    const world: Tables = {
      detachments: [det('M'), det('T', { parent_detachment_id: 'M', status: 'terminated', end_date: '2026-10-01' })],
      idof_entries: [line('M', 4), line('T', 2)],
      employees: [...emps('M', 4), ...emps('T', 1)],
    }
    const t = (await getCoverageForDetachments(fakeDb(world).db, ['T'], T)).get('T')!
    expect(t).toMatchObject({ kind: 'own', detachmentId: 'T', mainId: 'T', memberIds: ['T'], subIds: [], authorized: 2, onDuty: 1 })
  })

  it('no ids → empty map, no reads', async () => {
    const { db, reads } = fakeDb(poolWorld())
    expect((await getCoverageForDetachments(db, [], T)).size).toBe(0)
    expect(reads).toHaveLength(0)
  })

  it('duplicate requested ids yield one entry', async () => {
    const out = await getCoverageForDetachments(fakeDb(poolWorld()).db, ['M', 'M'], T)
    expect([...out.keys()]).toEqual(['M'])
  })

  // Catches (#2336): a saved-count store whose only permanent IDOF ENDED (dropped by the date-filtered read) reading as
  // uncovered, so its stale saved ds=3 revived as an authorized post.
  it('a store whose only permanent IDOF ENDED reads 0, not its saved ds=3 (loader level)', async () => {
    const ended = { ...line('U', 1), id: 'ended', end_date: '2026-10-01' } as IdofEntry
    const world: Tables = { detachments: [det('U', { ds_count: 3, ns_count: 0 })], idof_entries: [ended], employees: [] }
    const u = (await getCoverageForDetachments(fakeDb(world).db, ['U'], T)).get('U')!
    expect(u).toMatchObject({ kind: 'own', authorized: 0 })
  })

  // Catches (#2336): a saved-count sub adding nothing to its main's pool (the pin grey / undercounted).
  it('an uncovered saved-count sub adds its saved count to the pool', async () => {
    const world: Tables = { detachments: [det('M'), det('S', { parent_detachment_id: 'M', ds_count: 2, ns_count: 0 })], idof_entries: [line('M', 3)], employees: [] }
    const m = (await getCoverageForDetachments(fakeDb(world).db, ['M'], T)).get('M')!
    expect(m).toMatchObject({ kind: 'own', authorized: 5 })
  })

  it('a failed read throws (never a short, silent result)', async () => {
    await expect(getCoverageForDetachments(fakeDb(poolWorld(), 'employees').db, ['M'], T)).rejects.toThrow()
    await expect(getCoverageForDetachments(fakeDb(poolWorld(), 'idof_entries').db, ['M'], T)).rejects.toThrow()
  })

  it('a failed pool-resolution read (detachments) throws', async () => {
    await expect(getCoverageForDetachments(fakeDb(poolWorld(), 'detachments', 'range').db, ['M'], T)).rejects.toThrow()
  })

  it('a failed main-office lookup throws', async () => {
    const world = poolWorld()
    world.detachments!.push(det('HQ', { is_main_office: true }))
    await expect(getCoverageForDetachments(fakeDb(world, 'detachments', 'maybeSingle').db, ['M'], T)).rejects.toThrow(/main office/)
  })

  it('a failed overdue-movements read throws', async () => {
    const world = poolWorld()
    world.v_overdue_movements = [{ id: 'mv1', guard_id: 'M-g0' }]
    await expect(getCoverageForDetachments(fakeDb(world, 'v_overdue_movements').db, ['M'], T)).rejects.toThrow()
  })

  it('posts outside today’s window and inactive staff do not count (the fake ignores the query-side filters)', async () => {
    const world = poolWorld()
    const ended = { ...line('M', 9), id: 'ended', end_date: '2026-10-11' } as IdofEntry
    const future = { ...line('M', 9), id: 'future', start_date: '2026-10-13' } as IdofEntry
    world.idof_entries!.push(ended, future)
    world.employees!.push(...emps('M', 3, { status: 'resigned' }).map((e, i) => ({ ...e, id: `gone${i}` })))
    const m = (await getCoverageForDetachments(fakeDb(world).db, ['M', 'S'], T)).get('M')!
    expect(m).toMatchObject({ authorized: 8, onDuty: 8 })
  })
})
