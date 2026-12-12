import { describe, it, expect } from 'vitest'
import { splitPairs, tallyActivity, pairKey, loadDuplicateStores, type StoreRow, type DismissalRow } from '../duplicate-stores'
import type { DuplicatePair } from '@/lib/detachments/similar-names'

const store = (id: string, name: string, status = 'single_post'): StoreRow => ({
  id, name, status, city: null, client_id: 'ps', latitude: null, longitude: null, created_at: '2026-04-16T00:00:00Z',
})
const pair = (aId: string, bId: string): DuplicatePair => ({ aId, bId, tier: 'possible', score: 0.8, distanceKm: 0, reason: 'Very similar name' })
const dismissal = (a: string, b: string, nameA: string, nameB: string): DismissalRow => ({
  detachment_a_id: a, detachment_b_id: b, name_a: nameA, name_b: nameB, note: null, dismissed_by: 'u1', dismissed_at: '2026-10-08T03:00:00Z',
})

describe('splitPairs', () => {
  const A = store('a', 'Store 126'), B = store('b', 'Store 126 Complex')
  it('keeps a both-active pair open', () => {
    const { open, dismissed } = splitPairs([A, B], [pair('a', 'b')], [])
    expect(open.map((p) => p.key)).toEqual([pairKey('a', 'b')])
    expect(dismissed).toEqual([])
  })
  it('hides a pair with any terminated side', () => {
    const T = store('b', 'Store 126 Complex', 'terminated')
    expect(splitPairs([A, T], [pair('a', 'b')], []).open).toEqual([])
  })
  it('moves a dismissed pair with unchanged names to dismissed', () => {
    const { open, dismissed } = splitPairs([A, B], [pair('a', 'b')], [dismissal('a', 'b', 'Store 126', 'Store 126 Complex')])
    expect(open).toEqual([])
    expect(dismissed.map((p) => p.key)).toEqual(['a|b'])
  })
  it('re-surfaces a dismissed pair when either store was renamed since', () => {
    const { open, dismissed } = splitPairs([A, B], [pair('a', 'b')], [dismissal('a', 'b', 'Store 126', 'Old Name')])
    expect(open.map((p) => p.key)).toEqual(['a|b'])
    expect(dismissed).toEqual([])
  })
  it('a dismissed pair whose side is terminated is hidden from both lists, and comes back as dismissed once reactivated', () => {
    const T = store('b', 'Store 126 Complex', 'terminated')
    const d = [dismissal('a', 'b', 'Store 126', 'Store 126 Complex')]
    expect(splitPairs([A, T], [pair('a', 'b')], d)).toEqual({ open: [], dismissed: [] })
    expect(splitPairs([A, B], [pair('a', 'b')], d).dismissed.map((p) => p.key)).toEqual(['a|b'])
  })
  it('ignores a dismissal for a pair the matcher no longer flags', () => {
    expect(splitPairs([A, B], [], [dismissal('a', 'b', 'Store 126', 'Store 126 Complex')])).toEqual({ open: [], dismissed: [] })
  })
})

describe('tallyActivity', () => {
  it('counts on-duty guards, posts and sound-offs, and keeps the latest sound-off', () => {
    const m = tallyActivity(
      ['a', 'b'],
      [{ detachment_id: 'a' }, { detachment_id: 'a' }],
      [
        { detachment_id: 'a', submitted_at: '2026-10-01T01:00:00Z' },
        { detachment_id: 'a', submitted_at: '2026-10-07T23:30:00Z' },
      ],
      [{ detachment_id: 'b' }],
    )
    expect(m.get('a')).toEqual({ onDuty: 2, soundoffs60d: 2, lastSoundoff: '2026-10-07T23:30:00Z', posts: 0 })
    expect(m.get('b')).toEqual({ onDuty: 0, soundoffs60d: 0, lastSoundoff: null, posts: 1 })
  })
  it('ignores rows for stores outside the requested set', () => {
    const m = tallyActivity(['a'], [{ detachment_id: 'zzz' }], [], [])
    expect(m.get('a')).toEqual({ onDuty: 0, soundoffs60d: 0, lastSoundoff: null, posts: 0 })
    expect(m.has('zzz')).toBe(false)
  })
})

// ── loadDuplicateStores: a table-keyed mock that honours `.range()` paging ──
// A bare `await q` (no .range()) returns at most 1,000 rows, mirroring PostgREST's
// response cap — so a loader that skips fetchAllRows silently loses rows here too.
// Every builder call is recorded so tests can assert the filters the loader applies.
type Rows = Record<string, unknown>[]
type Call = { table: string; method: string; args: unknown[] }
function mockSupabase(tables: Record<string, Rows>, opts: { failRange?: { table: string; from: number } } = {}) {
  const calls: Call[] = []
  const client = {
    calls,
    from(table: string) {
      const rows = tables[table] ?? []
      calls.push({ table, method: 'from', args: [] })
      const rec = (method: string) => (...args: unknown[]) => { calls.push({ table, method, args }); return q }
      const q = {
        select: rec('select'),
        order: rec('order'),
        in: rec('in'),
        eq: rec('eq'),
        is: rec('is'),
        gte: rec('gte'),
        range: (from: number, to: number) => {
          if (opts.failRange && opts.failRange.table === table && opts.failRange.from === from) {
            return Promise.resolve({ data: null, error: { message: `boom at ${table}@${from}` } })
          }
          return Promise.resolve({ data: rows.slice(from, to + 1), error: null })
        },
        then: (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) =>
          Promise.resolve({ data: rows.slice(0, 1000), error: null }).then(res, rej),
      }
      return q
    },
  }
  return client
}

// 1,003 stores: filler in ~100 different clients (never similar to each other), plus
// a genuine look-alike pair sitting at indices 999 and 1000 — straddling the 1,000-row page.
function manyStores(): StoreRow[] {
  const rows: StoreRow[] = []
  for (let i = 0; i < 1003; i++) {
    rows.push({ ...store(`s${String(i).padStart(4, '0')}`, `zz${i}`), client_id: `c${i % 100}` })
  }
  rows[999] = { ...store('s0999', 'Store 126'), client_id: 'ps' }
  rows[1000] = { ...store('s1000', 'Store 126 Complex'), client_id: 'ps' }
  return rows
}

describe('loadDuplicateStores', () => {
  it('pages the stores read, so a pair spanning the page boundary is still found', async () => {
    const supabase = mockSupabase({ detachments: manyStores(), detachment_duplicate_dismissals: [] })
    const res = await loadDuplicateStores(supabase, { today: '2026-10-08', withActivity: false })
    expect(res.open.map((p) => p.key)).toEqual(['s0999|s1000'])
    expect(res.dismissed).toEqual([])
    expect(res.activity.size).toBe(0)
  })

  it('rejects when a later page errors, rather than returning partial results', async () => {
    const supabase = mockSupabase(
      { detachments: manyStores(), detachment_duplicate_dismissals: [] },
      { failRange: { table: 'detachments', from: 1000 } },
    )
    await expect(loadDuplicateStores(supabase, { today: '2026-10-08', withActivity: false })).rejects.toMatchObject({
      message: 'boom at detachments@1000',
    })
  })

  it('resolves who dismissed a pair', async () => {
    const supabase = mockSupabase({
      detachments: [store('a', 'Store 126'), store('b', 'Store 126 Complex')],
      detachment_duplicate_dismissals: [dismissal('a', 'b', 'Store 126', 'Store 126 Complex')],
      profiles: [{ id: 'u1', full_name: 'Alex Cruz' }],
    })
    const res = await loadDuplicateStores(supabase, { today: '2026-10-08', withActivity: true })
    expect(res.open).toEqual([])
    expect(res.dismissed.map((d) => [d.key, d.dismissedByName])).toEqual([['a|b', 'Alex Cruz']])
  })

  it('the card path (withActivity false) never reads profiles, so a profiles failure cannot hide the card', async () => {
    const supabase = mockSupabase(
      {
        detachments: [store('a', 'Store 126'), store('b', 'Store 126 Complex')],
        detachment_duplicate_dismissals: [dismissal('a', 'b', 'Store 126', 'Store 126 Complex')],
        profiles: [{ id: 'u1', full_name: 'Alex Cruz' }],
      },
      { failRange: { table: 'profiles', from: 0 } },
    )
    const res = await loadDuplicateStores(supabase, { today: '2026-10-08', withActivity: false })
    expect(supabase.calls.map((c) => c.table)).not.toContain('profiles')
    expect(res.dismissed.map((d) => [d.key, d.dismissedByName])).toEqual([['a|b', null]])
  })

  describe('withActivity', () => {
    const base = () => ({
      detachments: [store('a', 'Store 126'), store('b', 'Store 126 Complex')],
      detachment_duplicate_dismissals: [] as Rows,
      employees: [
        { id: 'e1', detachment_id: 'a' }, { id: 'e2', detachment_id: 'a' }, { id: 'e3', detachment_id: 'b' },
      ] as Rows,
      guard_soundoffs: [
        { id: 'g1', detachment_id: 'a', submitted_at: '2026-10-01T01:00:00Z' },
        { id: 'g2', detachment_id: 'a', submitted_at: '2026-10-07T23:30:00Z' },
      ] as Rows,
      branch_guard_slots: [{ id: 'p1', detachment_id: 'b' }] as Rows,
    })

    it('reads the three activity tables with the right filters and a 60-PHT-day window', async () => {
      const supabase = mockSupabase(base())
      const res = await loadDuplicateStores(supabase, { today: '2026-10-08', withActivity: true })
      const of = (table: string, method: string) => supabase.calls.filter((c) => c.table === table && c.method === method).map((c) => c.args)

      // 60 PHT days including today: 2026-08-10 PHT starts at 2026-08-09T16:00Z.
      expect(of('guard_soundoffs', 'gte')).toEqual([['submitted_at', '2026-08-09T16:00:00.000Z']])
      expect(of('guard_soundoffs', 'is')).toEqual([['deleted_at', null]])
      expect(of('employees', 'eq')).toEqual([['status', 'on_duty']])
      expect(of('employees', 'in')).toEqual([['detachment_id', ['a', 'b']]])
      expect(of('guard_soundoffs', 'in')).toEqual([['detachment_id', ['a', 'b']]])
      expect(of('branch_guard_slots', 'in')).toEqual([['detachment_id', ['a', 'b']]])

      const pv = res.open[0]
      expect(res.activity.get(pv.a.id)).toEqual({ onDuty: 2, soundoffs60d: 2, lastSoundoff: '2026-10-07T23:30:00Z', posts: 0 })
      expect(res.activity.get(pv.b.id)).toEqual({ onDuty: 1, soundoffs60d: 0, lastSoundoff: null, posts: 1 })
    })

    it('skips the activity reads when withActivity is false', async () => {
      const supabase = mockSupabase(base())
      await loadDuplicateStores(supabase, { today: '2026-10-08', withActivity: false })
      expect(supabase.calls.map((c) => c.table)).not.toContain('employees')
    })

    it('rejects when an activity read fails', async () => {
      const supabase = mockSupabase(base(), { failRange: { table: 'guard_soundoffs', from: 0 } })
      await expect(loadDuplicateStores(supabase, { today: '2026-10-08', withActivity: true })).rejects.toMatchObject({
        message: 'boom at guard_soundoffs@0',
      })
    })
  })
})
