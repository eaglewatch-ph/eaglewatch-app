// #2225: the History page resolves the anchors of the End legs on a page with ONE loadGuardStartEndRows per distinct guard (plus anchorAt)
// instead of resolveAnchor's two queries per End. Same answers: the batch is checked against resolveAnchor over an in-memory table.
import { describe, it, expect, vi } from 'vitest'

vi.mock('@/lib/dtr-scope', () => ({ periodLockState: vi.fn() }))

import { batchedAnchorResolver, resolveAnchor } from '../edit-lock'

type DbRow = { id: string; guard_id: string; type: string; submitted_at: string; detachment_id: string | null; deleted_at: string | null }

/** An in-memory guard_soundoffs implementing exactly the chain the two loaders use; counts every from(). */
function fakeDb(rows: DbRow[]) {
  const state = { queries: 0 }
  const ms = (s: string) => Date.parse(s)
  const client = {
    from: () => {
      state.queries += 1
      const filters: Array<(r: DbRow) => boolean> = []
      let asc = true
      let lim = Infinity
      const b: Record<string, unknown> = new Proxy({}, {
        get(_t, prop: string) {
          if (prop === 'then') {
            return (res: (v: unknown) => unknown) => {
              const out = rows.filter((r) => filters.every((f) => f(r)))
                .sort((x, y) => (asc ? 1 : -1) * (ms(x.submitted_at) - ms(y.submitted_at)))
                .slice(0, lim)
                .map((r) => ({ id: r.id, type: r.type, submitted_at: r.submitted_at, detachment_id: r.detachment_id }))
              return Promise.resolve({ data: out, error: null }).then(res)
            }
          }
          return (...a: unknown[]) => {
            if (prop === 'eq') filters.push((r) => (r as Record<string, unknown>)[a[0] as string] === a[1])
            else if (prop === 'in') filters.push((r) => (a[1] as unknown[]).includes((r as Record<string, unknown>)[a[0] as string]))
            else if (prop === 'is') filters.push((r) => (r as Record<string, unknown>)[a[0] as string] === a[1])
            else if (prop === 'gte') filters.push((r) => ms(r.submitted_at) >= ms(a[1] as string))
            else if (prop === 'gt') filters.push((r) => ms(r.submitted_at) > ms(a[1] as string))
            else if (prop === 'lte') filters.push((r) => ms(r.submitted_at) <= ms(a[1] as string))
            else if (prop === 'lt') filters.push((r) => ms(r.submitted_at) < ms(a[1] as string))
            else if (prop === 'order') asc = (a[1] as { ascending: boolean }).ascending
            else if (prop === 'limit') lim = a[0] as number
            return b
          }
        },
      })
      return b
    },
  }
  return { client, state }
}

let n = 0
const so = (guard: string, type: string, iso: string, det: string | null = 'd1', deleted: string | null = null): DbRow =>
  ({ id: `r${++n}`, guard_id: guard, type, submitted_at: iso, detachment_id: det, deleted_at: deleted })

// Two guards. g1: closed pair, an open Start + its End across midnight, an orphan End, a deleted Start; plus an End ~70 days later (second window).
const ROWS: DbRow[] = [
  so('g1', 'start', '2026-09-01T00:00:00.000Z', 'dA'), so('g1', 'end', '2026-09-01T10:00:00.000Z', 'dA'),
  so('g1', 'start', '2026-09-02T10:00:00.000Z', 'dB'), so('g1', 'end', '2026-09-03T00:30:00.000Z', 'dB'), // across midnight
  so('g1', 'end', '2026-09-05T03:00:00.000Z', 'dC'),                                                       // orphan (closed above)
  so('g1', 'start', '2026-09-06T01:00:00.000Z', 'dD', '2026-09-07T00:00:00Z'),                              // soft-deleted: never anchors
  so('g1', 'end', '2026-09-06T09:00:00.000Z', 'dC'),
  so('g1', 'start', '2026-11-10T00:00:00.000Z', 'dE'), so('g1', 'end', '2026-11-10T09:00:00.000Z', 'dE'),  // ~70 days after the first cluster
  so('g2', 'start', '2026-09-02T12:00:00.000Z', 'dF'), so('g2', 'end', '2026-09-03T01:00:00.000Z', 'dF'),
  so('g2', 'end', '2026-09-03T01:00:00.000Z', 'dG'),                                                        // a tied End at the same instant
]
const legs = ROWS.filter((r) => r.deleted_at === null).map((r) => ({ id: r.id, guard_id: r.guard_id, type: r.type, submitted_at: r.submitted_at, detachment_id: r.detachment_id }))

describe('batchedAnchorResolver', () => {
  it('returns exactly resolveAnchor for every leg (start, end, orphan end, tie, far-apart dates)', async () => {
    const batch = batchedAnchorResolver(fakeDb(ROWS).client, legs)
    for (const leg of legs) {
      const expected = await resolveAnchor(fakeDb(ROWS).client, leg)
      expect(await batch(leg), `${leg.guard_id} ${leg.type} ${leg.submitted_at}`).toEqual(expected)
    }
  })

  it('reads each guard once: 3 queries for a guard whose Ends fit one window, not 2 per End', async () => {
    const g2Legs = legs.filter((l) => l.guard_id === 'g2')
    const db = fakeDb(ROWS)
    const batch = batchedAnchorResolver(db.client, g2Legs)
    await Promise.all(g2Legs.map((l) => batch(l)))
    expect(db.state.queries).toBe(3) // the window + the latest Start and End before it (loadGuardStartEndRows)
    const perEnd = fakeDb(ROWS)
    for (const l of g2Legs.filter((x) => x.type === 'end')) await resolveAnchor(perEnd.client, l)
    expect(perEnd.state.queries).toBeGreaterThan(3 - 1) // 2 per End leg
  })

  it('a page of many Ends of ONE guard inside 33 days is still one window', async () => {
    const g1Early = legs.filter((l) => l.guard_id === 'g1' && l.submitted_at < '2026-10-01')
    const db = fakeDb(ROWS)
    const batch = batchedAnchorResolver(db.client, g1Early)
    await Promise.all(g1Early.map((l) => batch(l)))
    expect(db.state.queries).toBe(3)
  })

  it('Ends further apart than one window get a second window (still exact)', async () => {
    const g1 = legs.filter((l) => l.guard_id === 'g1')
    const db = fakeDb(ROWS)
    const batch = batchedAnchorResolver(db.client, g1)
    await Promise.all(g1.map((l) => batch(l)))
    expect(db.state.queries).toBe(6)
  })

  it('only loads guards that are asked about, and a leg that was not in the batch falls back to resolveAnchor', async () => {
    const db = fakeDb(ROWS)
    const batch = batchedAnchorResolver(db.client, legs)
    await batch(legs.find((l) => l.guard_id === 'g2' && l.type === 'end')!)
    expect(db.state.queries).toBe(3)
    const stranger = { id: 'x', guard_id: 'g2', type: 'end', submitted_at: '2027-01-01T00:00:00.000Z', detachment_id: 'dZ' }
    expect(await batch(stranger)).toEqual(await resolveAnchor(fakeDb(ROWS).client, stranger))
  })

  it('a start / day_off anchors to itself without a query; a bad timestamp or a failed read is null', async () => {
    const db = fakeDb(ROWS)
    const batch = batchedAnchorResolver(db.client, legs)
    expect(await batch({ guard_id: 'g1', type: 'start', submitted_at: '2026-09-09T22:00:00.000Z', detachment_id: 'dA' })).toEqual({ workDate: '2026-09-10', anchorDetachmentId: 'dA' })
    expect(db.state.queries).toBe(0)
    expect(await batch({ guard_id: 'g1', type: 'end', submitted_at: 'garbage', detachment_id: null })).toBeNull()
    const broken = batchedAnchorResolver({ from: () => { throw new Error('boom') } }, legs)
    expect(await broken(legs.find((l) => l.type === 'end')!)).toBeNull()
  })
})
