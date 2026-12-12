import { describe, it, expect } from 'vitest'
import { deriveStaleEntities, getSaInspectionStaleness } from '../inspection-staleness'

const NOW = new Date('2026-06-18T00:00:00Z').getTime()

describe('deriveStaleEntities', () => {
  it('flags never-inspected (null last) as stalest', () => {
    const r = deriveStaleEntities([{ id: 'a', name: 'A' }], { a: null }, NOW, 7)
    expect(r).toHaveLength(1)
    expect(r[0].daysSince).toBeNull()
  })

  it('flags ≥ threshold; keeps fresh out', () => {
    const last = { a: '2026-06-01T00:00:00Z', b: '2026-06-17T00:00:00Z' }
    const r = deriveStaleEntities(
      [
        { id: 'a', name: 'A' },
        { id: 'b', name: 'B' },
      ],
      last,
      NOW,
      7,
    )
    expect(r.map((x) => x.id)).toEqual(['a'])
  })

  it('sorts stalest-first with nulls on top', () => {
    const last = { a: '2026-06-10T00:00:00Z', b: null }
    const r = deriveStaleEntities(
      [
        { id: 'a', name: 'A' },
        { id: 'b', name: 'B' },
      ],
      last,
      NOW,
      7,
    )
    expect(r.map((x) => x.id)).toEqual(['b', 'a'])
  })
})

// ---- getSaInspectionStaleness: every table is read by inspected_at (visit start, submitted_at when undated) ----

type Row = Record<string, unknown>
function fakeSb(tables: Record<string, Row[]>) {
  const selects: Record<string, string> = {}
  return {
    selects,
    from(table: string) {
      const b: Record<string, unknown> = {}
      b.select = (cols: string) => { selects[table] = cols; return b }
      b.in = () => b
      b.is = () => b
      b.then = (res: (v: unknown) => unknown) => res({ data: tables[table] ?? [] })
      return b
    },
  }
}

const NOW_MS = Date.now()
const iso = (daysAgo: number) => new Date(NOW_MS - daysAgo * 86_400_000).toISOString()
const ENTITIES = [{ id: 's1', name: 'Store 1', detachmentId: 'd1' }]

describe('getSaInspectionStaleness', () => {
  it('every table reads inspected_at (not submitted_at), DET included', async () => {
    const sb = fakeSb({})
    await getSaInspectionStaleness(sb, ENTITIES)
    expect(sb.selects.sa_inspections_sp).toBe('store_id, inspected_at')
    expect(sb.selects.sa_inspections_planet_sports_sp).toBe('store_id, inspected_at')
    expect(sb.selects.sa_inspections_det).toBe('detachment_id, inspected_at')
    expect(sb.selects.sa_inspections_planet_sports_det).toBe('detachment_id, inspected_at')
  })

  it('a visit filed late counts at its visit start: visited 10 days ago, filed today -> stale at 7d', async () => {
    const sb = fakeSb({ sa_inspections_sp: [{ store_id: 's1', inspected_at: iso(10), submitted_at: iso(0) }] })
    const { stale } = await getSaInspectionStaleness(sb, ENTITIES, { thresholdDays: 7 })
    expect(stale.map((s) => s.id)).toEqual(['s1'])
    expect(stale[0].daysSince).toBe(10)
  })

  it('a late-filed OLDER visit does not beat a newer inspection', async () => {
    const sb = fakeSb({
      sa_inspections_sp: [
        { store_id: 's1', inspected_at: iso(2) },
        { store_id: 's1', inspected_at: iso(20) }, // filed today, but the visit was 20 days ago
      ],
    })
    const { stale } = await getSaInspectionStaleness(sb, ENTITIES, { thresholdDays: 7 })
    expect(stale).toEqual([])
  })

  it('newest across SP, Planet Sports SP and DET wins (DET by inspected_at)', async () => {
    const sb = fakeSb({
      sa_inspections_sp: [{ store_id: 's1', inspected_at: iso(30) }],
      sa_inspections_planet_sports_sp: [{ store_id: 's1', inspected_at: iso(25) }],
      sa_inspections_det: [{ detachment_id: 'd1', inspected_at: iso(1) }],
    })
    expect((await getSaInspectionStaleness(sb, ENTITIES)).stale).toEqual([])
  })

  it('a det visit filed late counts at its visit start: visited 10 days ago, filed today -> stale at 7d', async () => {
    const sb = fakeSb({ sa_inspections_det: [{ detachment_id: 'd1', inspected_at: iso(10), submitted_at: iso(0) }] })
    const { stale } = await getSaInspectionStaleness(sb, ENTITIES, { thresholdDays: 7 })
    expect(stale[0].daysSince).toBe(10)
  })

  it('compares instants, not strings (+08:00 spelling vs Z)', async () => {
    // Lexicographically '2026-...T23:00:00+08:00' > '2026-...T20:00:00Z', but it is the EARLIER instant (15:00Z).
    const sb = fakeSb({
      sa_inspections_sp: [{ store_id: 's1', inspected_at: '2026-06-01T23:00:00+08:00' }],
      sa_inspections_planet_sports_sp: [{ store_id: 's1', inspected_at: '2026-06-01T20:00:00Z' }],
    })
    const { stale } = await getSaInspectionStaleness(sb, ENTITIES, { thresholdDays: 1 })
    expect(stale[0].lastIso).toBe('2026-06-01T20:00:00Z')
  })

  it('threshold flips at the boundary (just inside -> fresh, just past -> stale)', async () => {
    const inside = fakeSb({ sa_inspections_sp: [{ store_id: 's1', inspected_at: new Date(Date.now() - 6.9 * 86_400_000).toISOString() }] })
    const past = fakeSb({ sa_inspections_sp: [{ store_id: 's1', inspected_at: new Date(Date.now() - 7.1 * 86_400_000).toISOString() }] })
    expect((await getSaInspectionStaleness(inside, ENTITIES, { thresholdDays: 7 })).stale).toEqual([])
    expect((await getSaInspectionStaleness(past, ENTITIES, { thresholdDays: 7 })).stale.map((s) => s.id)).toEqual(['s1'])
  })
})
