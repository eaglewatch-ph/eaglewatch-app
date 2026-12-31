import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { buildSoundoffPageData } from '../soundoff-page-data'

vi.mock('@/lib/employees/pii-lookup', () => ({ loadEmployeePii: async () => new Map() }))
const admin = vi.hoisted(() => ({ client: null as unknown }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => admin.client }))

// Speed + correctness of the sound-off page loader: the reads must overlap (no waterfall), every id-list read must be
// chunked (never a 100+ UUID .in()), the newest audit row wins, and the reused-photo check is streamed off the grid path.

type Row = Record<string, unknown>
type Query = { table: string; ins: Array<[string, string[]]>; nots: number }

const N = 120 // > 100 sound-offs, > 2 chunks of 50

const IDOF = (detachment_id: string) => ({
  id: `idof-${detachment_id}`, detachment_id, post_type: 'permanent', request_type: 'increase',
  start_date: '2026-01-01', end_date: null,
  sun_ds_count: 1, mon_ds_count: 1, tue_ds_count: 1, wed_ds_count: 1, thu_ds_count: 1, fri_ds_count: 1, sat_ds_count: 1,
  sun_ns_count: 0, mon_ns_count: 0, tue_ns_count: 0, wed_ns_count: 0, thu_ns_count: 0, fri_ns_count: 0, sat_ns_count: 0,
  hours_per_day: 8, shift: 'day',
})
const DET = (i: number) => ({
  id: `det-${i}`, name: `Store ${String(i).padStart(3, '0')}`, city: 'Iloilo', area: null, store_group: 1, status: 'operational',
  end_date: null, ds_count: 0, ns_count: 0, duty_ds_start: null, duty_ds_end: null, duty_ns_start: null, duty_ns_end: null,
  shift_cutoff_time: null,
})
const SO = (i: number, extra: Row = {}) => ({
  id: `so-${i}`, guard_id: `g-${i}`, detachment_id: `det-${i}`, type: 'start', shift: 'DS', hours_rendered: null,
  photo_url: null, photo_source: null, latitude: null, longitude: null, submitted_at: '2026-10-02T09:00:00+08:00',
  updated_at: null, submitted_by: `user-${i}`, last_edited_by: null, edit_reason_code: null, edit_reason_detail: null,
  employees: { full_name: `Guard ${i}`, contact_number: null }, ...extra,
})

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>((r) => { resolve = r })
  return { promise, resolve }
}

function fake(tables: Record<string, Row[]>, opts: { gates?: Record<string, Promise<void>>; gateReuse?: Promise<void>; failPhotoReuse?: boolean } = {}) {
  const queries: Query[] = []
  const events: string[] = []
  const rpc = vi.fn(async (name: string) => {
    events.push(`rpc:${name}`)
    return name === 'load_store_groups'
      ? { data: { branches: [], names: [], relievers: [] }, error: null }
      : { data: [], error: null }
  })
  const chain = (table: string): unknown => {
    const q: Query = { table, ins: [], nots: 0 }
    let range: [number, number] | null = null
    queries.push(q)
    events.push(`from:${table}`)
    const proxy: unknown = new Proxy(function () {}, {
      get(_t, prop) {
        if (prop === 'then') {
          return (res: (v: unknown) => unknown, rej: (e: unknown) => unknown) => {
            const run = async () => {
              await opts.gates?.[table]
              if (q.nots > 0) await opts.gateReuse
              if (opts.failPhotoReuse && table === 'guard_soundoffs' && q.nots > 0) {
                return { data: null, error: { message: 'photo read failed' }, status: 400 }
              }
              let rows = (tables[table] ?? []).filter((r) => q.ins.every(([col, ids]) => ids.includes(r[col] as string)))
              if (range) rows = rows.slice(range[0], range[1] + 1)
              events.push(`done:${table}`)
              return { data: rows, error: null, status: 200 }
            }
            return run().then(res, rej)
          }
        }
        if (prop === 'single' && table === 'clients') return () => Promise.resolve({ data: { id: 'c1' }, error: null })
        if (prop === 'in') return (col: string, ids: string[]) => { q.ins.push([col, ids]); return proxy }
        if (prop === 'not') return () => { q.nots++; return proxy }
        if (prop === 'range') return (a: number, b: number) => { range = [a, b]; return proxy }
        return () => proxy
      },
      apply() { return proxy },
    })
    return proxy
  }
  const client = { from: chain, rpc }
  admin.client = client
  return { client, queries, events, rpc }
}

const baseTables = (): Record<string, Row[]> => {
  const idx = Array.from({ length: N }, (_, i) => i)
  return {
    detachments: idx.map(DET),
    idof_entries: idx.map((i) => IDOF(`det-${i}`)),
    guard_soundoffs: idx.map((i) => SO(i)),
    employees: idx.map((i) => ({ id: `emp-${i}`, user_id: `user-${i}`, full_name: `Editor ${i}` })),
  }
}

const run = (sb: unknown, extra: Record<string, unknown> = {}) => buildSoundoffPageData({
  supabase: sb as never, clientName: 'Planet Sports', userId: 'u1', isAdmin: true, isSA: false, dateStr: '2026-10-02', ...extra,
})
const cells = (data: Awaited<ReturnType<typeof run>>) =>
  data.saSections.flatMap((s) => s.groups.flatMap((g) => g.detachments))
const snapOf = (data: Awaited<ReturnType<typeof run>>, i: number) =>
  cells(data).find((d) => d.id === `det-${i}`)!.dsStartList[0]
const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); await new Promise((r) => setTimeout(r, 0)) }

describe('buildSoundoffPageData — overlapped reads', () => {
  let errSpy: ReturnType<typeof vi.spyOn>
  beforeEach(() => { errSpy = vi.spyOn(console, 'error').mockImplementation(() => {}) })
  afterEach(() => { errSpy.mockRestore() })

  it('issues the store-groups RPC before the sound-off read has resolved', async () => {
    const gate = deferred()
    const sb = fake(baseTables(), { gates: { guard_soundoffs: gate.promise } })
    const p = run(sb.client)
    await flush()
    expect(sb.rpc.mock.calls.filter(([n]) => n === 'load_store_groups')).toHaveLength(1)
    expect(sb.events).not.toContain('done:guard_soundoffs')
    gate.resolve()
    await p
  })

  it('starts the sound-off dependent reads (audit, extensions, undertime, editors) while the IDOF read is still pending', async () => {
    const gate = deferred()
    const sb = fake(baseTables(), { gates: { idof_entries: gate.promise } })
    const p = run(sb.client)
    await flush()
    const started = sb.queries.map((q) => q.table)
    for (const t of ['guard_soundoff_audit', 'duty_extensions', 'undertime_reports', 'employees']) expect(started).toContain(t)
    gate.resolve()
    await p
  })

  it('starts the closed-periods read before the sound-off read resolves', async () => {
    const gate = deferred()
    const tables = baseTables()
    tables.detachments = [{ ...DET(0), status: 'terminated', end_date: '2026-10-05' }, ...tables.detachments.slice(1)]
    const sb = fake(tables, { gates: { guard_soundoffs: gate.promise } })
    const p = run(sb.client)
    await flush()
    expect(sb.queries.map((q) => q.table)).toContain('detachment_closures')
    gate.resolve()
    await p
  })

  it('produces the same grid as before: every store drawn with its sound-off and editor name', async () => {
    const sb = fake(baseTables())
    const data = await run(sb.client)
    expect(data.stats.totalStores).toBe(N)
    const s = snapOf(data, 7)
    expect(s.guardName).toBe('Guard 7')
    expect(s.submittedByName).toBe('Editor 7')
    expect(s.prior).toBeNull()
  })
})

describe('buildSoundoffPageData — chunked id lists', () => {
  it('never sends more than 50 ids in any .in() (sound-off, audit, extension, undertime, editor reads)', async () => {
    const sb = fake(baseTables())
    await run(sb.client)
    const byTable = new Map<string, number>()
    for (const q of sb.queries) for (const [, ids] of q.ins) {
      expect(ids.length).toBeLessThanOrEqual(50)
      byTable.set(q.table, Math.max(byTable.get(q.table) ?? 0, ids.length))
    }
    // …and the lists really were split, not skipped.
    expect(sb.queries.filter((q) => q.table === 'guard_soundoff_audit')).toHaveLength(3)
    expect(sb.queries.filter((q) => q.table === 'duty_extensions')).toHaveLength(3)
    expect(sb.queries.filter((q) => q.table === 'undertime_reports')).toHaveLength(3)
    expect(sb.queries.filter((q) => q.table === 'employees' && q.ins.some(([c]) => c === 'user_id'))).toHaveLength(3)
  })

  it('splits the SA-name lookup and still resolves every name', async () => {
    const tables = baseTables()
    tables.detachment_supervisors = Array.from({ length: N }, (_, i) => ({ detachment_id: `det-${i}`, employee_id: `emp-${i}` }))
    const sb = fake(tables)
    const data = await run(sb.client)
    for (const q of sb.queries) for (const [, ids] of q.ins) expect(ids.length).toBeLessThanOrEqual(50)
    expect(sb.queries.filter((q) => q.table === 'employees' && q.ins.some(([c]) => c === 'id'))).toHaveLength(3)
    expect(data.stats.totalStores).toBe(N)
  })

  it('keeps the newest audit row per sound-off whatever order the rows come back in', async () => {
    const tables = baseTables()
    tables.guard_soundoff_audit = [
      { id: 'a1', soundoff_id: 'so-3', type: 'end', shift: 'NS', hours_rendered: 1, audited_at: '2026-10-02T01:00:00Z' },
      { id: 'a3', soundoff_id: 'so-3', type: 'start', shift: 'DS', hours_rendered: 3, audited_at: '2026-10-02T03:00:00Z' },
      { id: 'a2', soundoff_id: 'so-3', type: 'day_off', shift: null, hours_rendered: 2, audited_at: '2026-10-02T02:00:00Z' },
      // a sound-off in a later chunk
      { id: 'b1', soundoff_id: 'so-110', type: 'end', shift: 'DS', hours_rendered: 5, audited_at: '2026-10-02T05:00:00Z' },
      { id: 'b2', soundoff_id: 'so-110', type: 'start', shift: 'NS', hours_rendered: 4, audited_at: '2026-10-02T04:00:00Z' },
    ]
    const data = await run(fake(tables).client)
    expect(snapOf(data, 3).prior).toEqual({ type: 'start', shift: 'DS', hoursRendered: 3 })
    expect(snapOf(data, 110).prior).toEqual({ type: 'end', shift: 'DS', hoursRendered: 5 })
  })

  it('still degrades (no prior / no editor name) rather than crashing when a chunked side read fails', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const tables = baseTables()
    tables.guard_soundoff_audit = [{ id: 'a1', soundoff_id: 'so-3', type: 'end', shift: 'DS', hours_rendered: 1, audited_at: '2026-10-02T01:00:00Z' }]
    const sb = fake(tables)
    const origFrom = sb.client.from
    sb.client.from = (t: string) => {
      if (t !== 'guard_soundoff_audit') return origFrom(t)
      const bad: unknown = new Proxy(function () {}, {
        get(_t, prop) {
          if (prop === 'then') return (res: (v: unknown) => unknown) => res({ data: null, error: { message: 'down' }, status: 500 })
          return () => bad
        },
        apply() { return bad },
      })
      return bad
    }
    const data = await run(sb.client)
    expect(snapOf(data, 3).prior).toBeNull()
    errSpy.mockRestore()
  })
})

describe('buildSoundoffPageData — streamed reused-photo ids', () => {
  let errSpy: ReturnType<typeof vi.spyOn>
  beforeEach(() => { errSpy = vi.spyOn(console, 'error').mockImplementation(() => {}) })
  afterEach(() => { errSpy.mockRestore() })

  const photoTables = () => {
    const tables = baseTables()
    // so-1 and so-2 are the same guard with the same photo (a carried-over photo); so-3 has its own photo.
    tables.guard_soundoffs = [
      SO(1, { guard_id: 'gx', photo_url: 'https://x/p.jpg' }),
      SO(2, { guard_id: 'gx', photo_url: 'https://x/p.jpg' }),
      SO(3, { photo_url: 'https://x/q.jpg' }),
    ]
    return tables
  }

  it('resolves reusedPhotoIds to the flagged ids and no longer bakes photoReused into the grid snapshots', async () => {
    const data = await run(fake(photoTables()).client)
    expect([...(await data.reusedPhotoIds)].sort()).toEqual(['so-1', 'so-2'])
    expect(snapOf(data, 1).photoReused).toBeUndefined()
  })

  it('does not wait for the reuse read: the page data resolves while it is still pending', async () => {
    const gate = deferred()
    const sb = fake(photoTables(), { gateReuse: gate.promise })
    let reuseSettled = false
    const data = await run(sb.client)
    void data.reusedPhotoIds.then(() => { reuseSettled = true })
    await flush()
    expect(reuseSettled).toBe(false)
    expect(data.stats.totalStores).toBe(N)
    gate.resolve()
    expect([...(await data.reusedPhotoIds)].sort()).toEqual(['so-1', 'so-2'])
  })

  it('a failing reuse read resolves to [] (logged with a constant message + Error) and leaves the rest intact', async () => {
    const data = await run(fake(photoTables(), { failPhotoReuse: true }).client)
    expect(await data.reusedPhotoIds).toEqual([])
    expect(snapOf(data, 1).guardName).toBe('Guard 1')
    const call = errSpy.mock.calls.find(([m]: unknown[]) => typeof m === 'string' && m.includes('photo reuse'))
    expect(call).toBeDefined()
    expect(call![1]).toBeInstanceOf(Error)
  })

  it('the stats-only caller (includeGroups:false) never starts the reuse read', async () => {
    const sb = fake(photoTables())
    const data = await run(sb.client, { includeGroups: false })
    expect(await data.reusedPhotoIds).toEqual([])
    expect(sb.queries.filter((q) => q.nots > 0)).toHaveLength(0)
  })
})
