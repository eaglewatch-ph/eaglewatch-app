import { describe, it, expect } from 'vitest'
import { applyDetachmentFilters, postFilterByPreset, postFilterByClientGroup, resolveAndApplyPreset, NO_PHONE_OR_FILTER } from './apply-filters'
import { PERMANENT_OUT_STATUS_IN_LIST } from '@/lib/employee-statuses'

type R = { id: string }
const rows: R[] = [{ id: 'a' }, { id: 'b' }, { id: 'c' }]

describe('applyDetachmentFilters status', () => {
  it('adds .eq(status) when filter.status is set', () => {
    const calls: [string, unknown][] = []
    const q: any = { eq: (k: string, v: unknown) => { calls.push([k, v]); return q }, or: () => q, in: () => q }
    applyDetachmentFilters(q, { status: 'single_post' }, { clientList: [], pinnedIds: [], qTokens: [] })
    expect(calls).toContainEqual(['status', 'single_post'])
  })
  it('adds no status .eq when unset', () => {
    const calls: [string, unknown][] = []
    const q: any = { eq: (k: string, v: unknown) => { calls.push([k, v]); return q }, or: () => q, in: () => q }
    applyDetachmentFilters(q, {}, { clientList: [], pinnedIds: [], qTokens: [] })
    expect(calls.find(([k]) => k === 'status')).toBeUndefined()
  })
})

describe('applyDetachmentFilters q tokens', () => {
  function orQuery() {
    const orCalls: string[] = []
    const q: any = { eq: () => q, in: () => q, not: () => q, or: (e: string) => { orCalls.push(e); return q }, orCalls }
    return q
  }
  const clientList = [
    { id: 'c53', name: 'Omega Healthcare', client_number: 53, client_group_id: null },
    { id: 'c530', name: 'Other', client_number: 530, client_group_id: null },
  ]
  it('a digits-only token also matches a company by Client ID (exact)', () => {
    const q = orQuery()
    applyDetachmentFilters(q, {}, { clientList, pinnedIds: [], qTokens: ['53'] })
    expect(q.orCalls[0]).toContain('client_id.in.(c53)')
    expect(q.orCalls[0]).not.toContain('c530')
  })
  it('a non-numeric token never matches by Client ID', () => {
    const q = orQuery()
    applyDetachmentFilters(q, {}, { clientList, pinnedIds: [], qTokens: ['omega'] })
    expect(q.orCalls[0]).toContain('client_id.in.(c53)')
    expect(q.orCalls[0]).not.toContain('c530')
  })
  it('a company without a Client ID is never matched by a digits token', () => {
    const q = orQuery()
    applyDetachmentFilters(q, {}, { clientList: [{ id: 'cx', name: 'No Id', client_number: null, client_group_id: null }], pinnedIds: [], qTokens: ['0'] })
    expect(q.orCalls[0]).not.toContain('client_id')
  })

  // Final review B1-1 / B1-5: 60 companies match "acme". Names and ids sort in opposite orders, and the list arrives
  // shuffled, as the four loaders read it in different orders.
  const many = Array.from({ length: 60 }, (_, i) => ({ id: `id-${String(99 - i).padStart(2, '0')}`, name: `Acme ${String(i).padStart(2, '0')}`, client_number: i + 1000, client_group_id: null }))
  const shuffled = (seed: number) => [...many].sort((a, b) => ((a.client_number * seed) % 61) - ((b.client_number * seed) % 61))
  const idsIn = (orCall: string) => (orCall.match(/client_id\.in\.\(([^)]*)\)/)?.[1] ?? '').split(',').filter(Boolean)
  it('over 50 name matches keep the same companies whatever order the client list arrives in (by name, then id)', () => {
    const runs = [many, [...many].reverse(), shuffled(7), shuffled(13)].map((list) => {
      const q = orQuery(); applyDetachmentFilters(q, {}, { clientList: list, pinnedIds: [], qTokens: ['acme'] }); return idsIn(q.orCalls[0])
    })
    for (const ids of runs) expect(ids).toEqual(runs[0])
    expect(runs[0]).toEqual(many.slice(0, 50).map((c) => c.id))   // the first 50 by name
  })
  it('the exact Client ID match comes first even when over 50 companies match by name', () => {
    const q = orQuery()
    applyDetachmentFilters(q, {}, { clientList: [...shuffled(7), { id: 'zz', name: 'Zulu', client_number: 7, client_group_id: null }], pinnedIds: [], qTokens: ['7'] })
    expect(idsIn(q.orCalls[0])[0]).toBe('zz')
  })
  it('q=053 matches Client ID 53 (leading zero)', () => {
    const q = orQuery()
    applyDetachmentFilters(q, {}, { clientList, pinnedIds: [], qTokens: ['053'] })
    expect(idsIn(q.orCalls[0])).toEqual(['c53'])
  })
  it('three broad words send under 100 company ids in total (h12), in the same fixed order', () => {
    const q = orQuery()
    applyDetachmentFilters(q, {}, { clientList: shuffled(13), pinnedIds: [], qTokens: ['acme', 'a', 'e'] })
    const all = q.orCalls.flatMap(idsIn)
    expect(q.orCalls).toHaveLength(3)
    expect(all.length).toBeLessThan(100)
    for (const call of q.orCalls) expect(idsIn(call)).toEqual(many.slice(0, idsIn(call).length).map((c) => c.id))
  })
})

describe('postFilterByPreset', () => {
  it('no_supervisor keeps rows NOT in the supervised set', () => {
    expect(postFilterByPreset(rows, 'no_supervisor', { supervised: new Set(['b']), understaffed: new Set() }).map(r => r.id)).toEqual(['a','c'])
  })
  it('understaffed keeps only rows in the understaffed set', () => {
    expect(postFilterByPreset(rows, 'understaffed', { supervised: new Set(), understaffed: new Set(['c']) }).map(r => r.id)).toEqual(['c'])
  })
  it('returns rows unchanged for query-level / no presets', () => {
    expect(postFilterByPreset(rows, undefined, { supervised: new Set(), understaffed: new Set() })).toEqual(rows)
    expect(postFilterByPreset(rows, 'dar_off', { supervised: new Set(), understaffed: new Set() })).toEqual(rows)
  })
  it('critically_short keeps only rows in the criticallyShort set', () => {
    expect(
      postFilterByPreset(rows, 'critically_short', {
        supervised: new Set(), understaffed: new Set(), criticallyShort: new Set(['b']),
      }).map(r => r.id),
    ).toEqual(['b'])
  })
})

/** A fake table served through the .select().order().range() chain fetchAllRows drives (PostgREST-style slices). */
function pagedDb(tables: Record<string, { rows?: Record<string, unknown>[]; error?: { message: string } }>) {
  const log = { ranges: [] as [string, number, number][], order: [] as [string, unknown[]][] }
  const db: any = {
    from: (table: string) => {
      const t = tables[table] ?? { rows: [] }
      const b: any = {}
      b.select = () => b
      b.not = () => b
      b.order = (...a: unknown[]) => { log.order.push([table, a]); return b }
      b.range = async (from: number, to: number) => {
        log.ranges.push([table, from, to])
        if (t.error) return { data: null, error: t.error }
        return { data: (t.rows ?? []).slice(from, to + 1), error: null }
      }
      return b
    },
  }
  return { db, log }
}

describe('resolveAndApplyPreset — understaffed reads coverage_health snapshot', () => {
  // Row semantics: a=short (5 auth, 3 on_duty); b=fully covered (2 auth, 2 on_duty); c=no IDOF / authorized=0
  // (excluded by spec).
  const snapshotRows = [
    { detachment_id: 'a', authorized: 5, on_duty: 3 },
    { detachment_id: 'b', authorized: 2, on_duty: 2 },
    { detachment_id: 'c', authorized: 0, on_duty: 0 },
  ]

  it('keeps only the understaffed row (a) — excludes covered (b) and authorized=0 (c)', async () => {
    const { db } = pagedDb({ detachment_coverage_health: { rows: snapshotRows } })
    const result = await resolveAndApplyPreset(db, rows, { preset: 'understaffed' })
    expect(result.map(r => r.id)).toEqual(['a'])
  })

  it('understaffed never counts a sub (pooled) row — the pool is counted once, at its main', async () => {
    const { db } = pagedDb({
      detachment_coverage_health: {
        rows: [
          { detachment_id: 'm', authorized: 8, on_duty: 8, health: 'green', pooled_into_detachment_id: null },
          { detachment_id: 's', authorized: 3, on_duty: 0, health: 'pooled', pooled_into_detachment_id: 'm' },
        ],
      },
    })
    const result = await resolveAndApplyPreset(db, [{ id: 'm' }, { id: 's' }], { preset: 'understaffed' })
    expect(result).toEqual([])
  })

  it('a non-pooled row that still carries a stale pooled_into_detachment_id is judged as a normal row', async () => {
    const { db } = pagedDb({
      detachment_coverage_health: {
        rows: [{ detachment_id: 'g', authorized: 5, on_duty: 3, health: 'amber', pooled_into_detachment_id: 'old-main' }],
      },
    })
    const result = await resolveAndApplyPreset(db, [{ id: 'g' }], { preset: 'understaffed' })
    expect(result.map((r) => r.id)).toEqual(['g'])
  })

  it('returns empty when the snapshot is genuinely empty (cron not yet populated)', async () => {
    const { db } = pagedDb({ detachment_coverage_health: { rows: [] } })
    expect(await resolveAndApplyPreset(db, rows, { preset: 'understaffed' })).toEqual([])
  })

  it('reads the snapshot with the relation\'s real unique key as the paging tiebreak (it has no id column)', async () => {
    const { db, log } = pagedDb({ detachment_coverage_health: { rows: snapshotRows } })
    await resolveAndApplyPreset(db, rows, { preset: 'understaffed' })
    expect(log.order).toEqual([['detachment_coverage_health', ['detachment_id', { ascending: true }]]])
  })
})

describe('resolveAndApplyPreset — a failed preset read fails closed (never an empty or partial set)', () => {
  const boom = { message: 'connection reset' }

  it.each(['understaffed', 'critically_short'] as const)('%s: throws when the coverage read fails', async (preset) => {
    const { db } = pagedDb({ detachment_coverage_health: { error: boom } })
    await expect(resolveAndApplyPreset(db, rows, { preset })).rejects.toThrow(/coverage|health|read/i)
  })

  it('the thrown error keeps the underlying reason for the readable message', async () => {
    const { db } = pagedDb({ detachment_coverage_health: { error: boom } })
    await expect(resolveAndApplyPreset(db, rows, { preset: 'understaffed' })).rejects.toThrow(/connection reset/)
  })

  it('no_supervisor: throws the same readable message shape (not raw PostgREST text) when the supervisor read fails', async () => {
    const { db } = pagedDb({ detachment_supervisors: { error: boom } })
    await expect(resolveAndApplyPreset(db, rows, { preset: 'no_supervisor' })).rejects.toThrow(/^Could not read the supervisor assignments: connection reset/)
  })

  it('no_client_emails: throws when the clients read fails', async () => {
    const { db } = pagedDb({ clients: { error: boom } })
    await expect(resolveAndApplyPreset(db, rows, { preset: 'no_client_emails' })).rejects.toThrow(/client|read/i)
  })

  it('a failure on a LATER page also throws (no partial first page is returned)', async () => {
    const many = Array.from({ length: 1000 }, (_, i) => ({ detachment_id: `d${i}`, authorized: 1, on_duty: 0 }))
    const { db } = pagedDb({ detachment_coverage_health: { rows: many } })
    // page 1 full (1000 rows) -> page 2 requested; make page 2 fail
    const orig = db.from
    let calls = 0
    db.from = (t: string) => {
      const b = orig(t)
      const range = b.range
      b.range = async (f: number, to: number) => (++calls === 2 ? { data: null, error: boom } : range(f, to))
      return b
    }
    await expect(resolveAndApplyPreset(db, rows, { preset: 'understaffed' })).rejects.toThrow(/coverage|health|read/i)
  })
})

describe('resolveAndApplyPreset — paging past the 1,000-row PostgREST cap', () => {
  it('critically_short keeps every red store across pages (1,200 health rows, 1,100 red)', async () => {
    const health = Array.from({ length: 1200 }, (_, i) => ({
      detachment_id: `d${i}`, authorized: 1, on_duty: 0, health: i < 1100 ? 'red' : 'green',
    }))
    const sites = health.map((h) => ({ id: h.detachment_id }))
    const { db, log } = pagedDb({ detachment_coverage_health: { rows: health } })
    const result = await resolveAndApplyPreset(db, sites, { preset: 'critically_short' })
    expect(result).toHaveLength(1100)
    expect(log.ranges).toEqual([['detachment_coverage_health', 0, 999], ['detachment_coverage_health', 1000, 1999]])
  })

  it('no_client_emails pages the clients read too (1,100 clients with recipients)', async () => {
    const clients = Array.from({ length: 1100 }, (_, i) => ({ id: `c${i}`, client_email_recipients: ['x@y.ph'] }))
    const { db, log } = pagedDb({ clients: { rows: clients } })
    // a site whose client sits on page 2 inherits recipients -> dropped
    const out = await resolveAndApplyPreset(db, [{ id: 's1', client_id: 'c1050' }, { id: 's2', client_id: null }], { preset: 'no_client_emails' })
    expect(out.map((r) => r.id)).toEqual(['s2'])
    expect(log.ranges).toEqual([['clients', 0, 999], ['clients', 1000, 1999]])
  })
})

describe('applyDetachmentFilters no_phone', () => {
  it('narrows the query to sites whose phone is null or blank', () => {
    const ors: string[] = []
    const q: any = { eq: () => q, or: (s: string) => { ors.push(s); return q }, in: () => q }
    applyDetachmentFilters(q, { preset: 'no_phone' }, { clientList: [], pinnedIds: [], qTokens: [] })
    expect(ors).toEqual([NO_PHONE_OR_FILTER])
  })
  it('counts null, empty and whitespace-only numbers as no phone, never a real one', () => {
    // The quick view trims the number, so "   " shows as missing — the filter
    // (Postgres ~, same \s class as JS here) must agree.
    const [nullArm, matchArm] = NO_PHONE_OR_FILTER.split(',')
    expect(nullArm).toBe('contact_number.is.null')
    expect(matchArm.startsWith('contact_number.match.')).toBe(true)
    const blank = new RegExp(matchArm.slice('contact_number.match.'.length))
    for (const v of ['', '   ', '\t ']) expect(blank.test(v)).toBe(true)
    for (const v of ['0900 765 4321', ' (02) 8888-0000 ']) expect(blank.test(v)).toBe(false)
  })
  it('adds no phone filter for other presets', () => {
    const ors: string[] = []
    const q: any = { eq: () => q, or: (s: string) => { ors.push(s); return q }, in: () => q }
    applyDetachmentFilters(q, { preset: 'dar_off' }, { clientList: [], pinnedIds: [], qTokens: [] })
    expect(ors).toEqual([])
  })
})

describe('no_commander preset', () => {
  it('postFilterByPreset keeps rows NOT in the DC-covered set', () => {
    expect(postFilterByPreset(rows, 'no_commander', {
      supervised: new Set(), understaffed: new Set(), dcCovered: new Set(['a', 'c']),
    }).map(r => r.id)).toEqual(['b'])
  })

  it('resolveAndApplyPreset reads ACTIVE Detachment Commander rows only (the ops DC-missing set)', async () => {
    const calls: { table: string; eq: [string, string][]; not: unknown[][] }[] = []
    const supabase: any = {
      from: (table: string) => {
        const call = { table, eq: [] as [string, string][], not: [] as unknown[][] }
        calls.push(call)
        const b: any = {
          select: () => b,
          eq: (c: string, v: string) => { call.eq.push([c, v]); return b },
          not: (...a: unknown[]) => { call.not.push(a); return b },
          order: () => b,
          range: () => Promise.resolve({ data: [{ detachment_id: 'a' }], error: null }),
        }
        return b
      },
    }
    const out = await resolveAndApplyPreset(supabase, rows, { preset: 'no_commander' })
    expect(out.map(r => r.id)).toEqual(['b', 'c'])
    expect(calls.every(c => c.table === 'detachment_supervisors')).toBe(true)
    expect(calls[0].eq).toContainEqual(['position', 'Detachment Commander'])
    expect(calls[0].not[0]).toEqual(['employees.status', 'in', PERMANENT_OUT_STATUS_IN_LIST])
  })

  it('narrows the query to active sites unless a status filter is set', () => {
    const ins: unknown[][] = []
    const eqs: unknown[][] = []
    const q: any = { eq: (...a: unknown[]) => { eqs.push(a); return q }, or: () => q, in: (...a: unknown[]) => { ins.push(a); return q } }
    const ctx = { clientList: [], pinnedIds: [], qTokens: [] }
    applyDetachmentFilters(q, { preset: 'no_commander' }, ctx)
    expect(ins).toEqual([['status', ['operational', 'single_post']]])
    ins.length = 0
    applyDetachmentFilters(q, { preset: 'no_commander', status: 'terminated' }, ctx)
    expect(ins).toEqual([])
    expect(eqs).toContainEqual(['status', 'terminated'])
    applyDetachmentFilters(q, { preset: 'no_supervisor' }, ctx)
    expect(ins).toEqual([])
  })
})

describe('applyDetachmentFilters relation', () => {
  const ctx = { clientList: [], pinnedIds: [], qTokens: [] }
  function recorder() {
    const calls: [string, unknown[]][] = []
    const q: any = new Proxy({}, { get: (_t, m: string) => (...a: unknown[]) => { calls.push([m, a]); return q } })
    return { q, calls }
  }
  it("'sub' adds a query-level parent_detachment_id IS NOT NULL", () => {
    const { q, calls } = recorder()
    applyDetachmentFilters(q, { relation: 'sub' }, ctx)
    expect(calls).toContainEqual(['not', ['parent_detachment_id', 'is', null]])
  })
  it("'main' adds NO query filter (it is a JS post-filter, never an .in() of ids)", () => {
    const { q, calls } = recorder()
    applyDetachmentFilters(q, { relation: 'main' }, ctx)
    expect(calls).toEqual([])
  })
})

describe('resolveAndApplyPreset relation=main (JS post-filter)', () => {
  it('keeps only rows that are some other row\'s parent, paging the parent read with the id tiebreak', async () => {
    const all = [
      { id: 'm1', parent_detachment_id: null },
      { id: 's1', parent_detachment_id: 'm1' },
      { id: 's2', parent_detachment_id: 'm1' },
      { id: 'm2', parent_detachment_id: null },
      { id: 'solo', parent_detachment_id: null },
    ]
    const { db, log } = pagedDb({ detachments: { rows: all } })
    const out = await resolveAndApplyPreset(db, [{ id: 'm1' }, { id: 's1' }, { id: 'solo' }], { relation: 'main' })
    expect(out.map((r) => r.id)).toEqual(['m1'])
    expect(log.ranges).toEqual([['detachments', 0, 999]])
    expect(log.order).toEqual([['detachments', ['id', { ascending: true }]]])
  })
  it('a main whose subs are all outside the other filters still counts (the parent set is read over ALL detachments)', async () => {
    const { db } = pagedDb({ detachments: { rows: [{ id: 'm1', parent_detachment_id: null }, { id: 's1', parent_detachment_id: 'm1' }] } })
    expect((await resolveAndApplyPreset(db, [{ id: 'm1' }], { relation: 'main' })).map((r) => r.id)).toEqual(['m1'])
  })
  it('finds parents on a second page (1,200 rows, the only sub is past row 1,000)', async () => {
    const rows: Record<string, unknown>[] = Array.from({ length: 1200 }, (_, i) => ({ id: `d${String(i).padStart(4, '0')}`, parent_detachment_id: null }))
    rows[1150] = { id: 'd1150', parent_detachment_id: 'd0005' }
    const { db, log } = pagedDb({ detachments: { rows } })
    const out = await resolveAndApplyPreset(db, [{ id: 'd0005' }, { id: 'd0006' }], { relation: 'main' })
    expect(out.map((r) => r.id)).toEqual(['d0005'])
    expect(log.ranges).toEqual([['detachments', 0, 999], ['detachments', 1000, 1999]])
  })
  it('a failed read fails closed', async () => {
    const { db } = pagedDb({ detachments: { error: { message: 'connection reset' } } })
    await expect(resolveAndApplyPreset(db, [{ id: 'a' }], { relation: 'main' })).rejects.toThrow(/^Could not read the main\/sub links: connection reset/)
  })
  it('composes with a preset (relation first, then the preset set)', async () => {
    const { db } = pagedDb({
      detachments: { rows: [{ id: 'a', parent_detachment_id: null }, { id: 'b', parent_detachment_id: 'a' }] },
      detachment_coverage_health: { rows: [{ detachment_id: 'a', authorized: 5, on_duty: 1, health: 'red' }, { detachment_id: 'b', authorized: 5, on_duty: 1, health: 'red' }] },
    })
    const out = await resolveAndApplyPreset(db, [{ id: 'a' }, { id: 'b' }], { relation: 'main', preset: 'understaffed' })
    expect(out.map((r) => r.id)).toEqual(['a'])
  })
  it("relation='sub' needs no extra read (the query filter did it)", async () => {
    const { db, log } = pagedDb({})
    expect(await resolveAndApplyPreset(db, [{ id: 'x' }], { relation: 'sub' })).toEqual([{ id: 'x' }])
    expect(log.ranges).toEqual([])
  })
})

describe('Client Group filter (JS post-filter on client_id — never an .in() of ids)', () => {
  const clientList = [
    { id: 'c1', name: 'A', client_number: 1, client_group_id: 'g1' },
    { id: 'c2', name: 'B', client_number: 2, client_group_id: 'g1' },
    { id: 'c3', name: 'C', client_number: 3, client_group_id: 'g2' },
    { id: 'c4', name: 'D', client_number: 4, client_group_id: null },
  ]
  const sites = [
    { id: 's1', client_id: 'c1' }, { id: 's2', client_id: 'c2' }, { id: 's3', client_id: 'c3' },
    { id: 's4', client_id: 'c4' }, { id: 's5', client_id: null }, { id: 's6', client_id: 'gone' },
  ]
  const ids = (rs: { id: string }[]) => rs.map((r) => r.id)

  it('applyDetachmentFilters adds NO query filter for the group (even combined with company)', () => {
    const calls: [string, unknown[]][] = []
    const q: any = new Proxy({}, { get: (_t, m: string) => (...a: unknown[]) => { calls.push([m, a]); return q } })
    applyDetachmentFilters(q, { clientGroup: 'g1', company: 'c1' }, { clientList, pinnedIds: [], qTokens: [] })
    expect(calls).toEqual([['eq', ['client_id', 'c1']]])
  })
  it('a group uuid keeps the sites of that group\'s companies', () => {
    expect(ids(postFilterByClientGroup(sites, 'g1', clientList))).toEqual(['s1', 's2'])
    expect(ids(postFilterByClientGroup(sites, 'g2', clientList))).toEqual(['s3'])
  })
  it("'none' keeps sites whose company has no group, has no company, or is unknown", () => {
    expect(ids(postFilterByClientGroup(sites, 'none', clientList))).toEqual(['s4', 's5', 's6'])
  })
  it('a group with no companies, or a garbled uuid, yields zero rows without throwing', () => {
    expect(postFilterByClientGroup(sites, 'g-empty', clientList)).toEqual([])
    expect(postFilterByClientGroup(sites, 'not-a-uuid', clientList)).toEqual([])
  })
  it('no group filter returns the rows untouched', () => {
    expect(postFilterByClientGroup(sites, undefined, clientList)).toBe(sites)
  })
  it('resolveAndApplyPreset applies it, and ANDs with a company already narrowed in the query', async () => {
    const { db, log } = pagedDb({})
    expect(ids(await resolveAndApplyPreset(db, sites, { clientGroup: 'g1' }, clientList))).toEqual(['s1', 's2'])
    // company c3 (group g2) AND group g1 -> nothing
    expect(await resolveAndApplyPreset(db, [{ id: 's3', client_id: 'c3' }], { company: 'c3', clientGroup: 'g1' }, clientList)).toEqual([])
    expect(log.ranges).toEqual([])
  })
  it('composes with a preset (group first, then the preset anti-join)', async () => {
    const { db } = pagedDb({ detachment_coverage_health: { rows: [
      { detachment_id: 's1', authorized: 2, on_duty: 0, health: 'red', pooled_into_detachment_id: null },
      { detachment_id: 's3', authorized: 2, on_duty: 0, health: 'red', pooled_into_detachment_id: null },
    ] } })
    expect(ids(await resolveAndApplyPreset(db, sites, { clientGroup: 'g1', preset: 'critically_short' }, clientList))).toEqual(['s1'])
  })
  it('FAILS CLOSED when the group is set but the caller passed no client list (never an unfiltered set)', async () => {
    const { db } = pagedDb({})
    await expect(resolveAndApplyPreset(db, sites, { clientGroup: 'g1' })).rejects.toThrow(/client list/i)
  })
})
