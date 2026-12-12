// lib/experience/trend-export.test.ts
import { describe, expect, it } from 'vitest'
import { trendExportRows } from './trend-export'
import { trendSeries } from './flow'
import { clipTrendOutliers } from './trend-clip'
import type { GainedRow, LostRow } from './types'

const TODAY = '2026-08-24'

function gained(hireDate: string, totalYears: number): GainedRow {
  return {
    id: `g-${hireDate}-${totalYears}`, name: 'G', code: null, hireDate, detachment: 'D',
    isRehire: false, ewYears: totalYears, outsideYears: 0, totalYears,
  } as GainedRow
}
function lost(exitDate: string, totalYearsLost: number): LostRow {
  return {
    id: `l-${exitDate}-${totalYearsLost}`, name: 'L', code: null, exitDate, detachment: 'D',
    reason: 'resigned', subReason: null, tenureAtExitYears: totalYearsLost, totalYearsLost,
  } as LostRow
}

describe('trendExportRows', () => {
  it('emits one row per trailing-12 month, zipped with head-counts', () => {
    const rows = trendExportRows(
      [gained('2026-08-02', 3), gained('2026-08-11', 1)],
      [lost('2026-08-05', 2)],
      TODAY,
    )
    expect(rows).toHaveLength(12)
    const aug = rows[rows.length - 1]
    expect(aug.month).toBe('2026-08')
    expect(aug.gainedYears).toBeCloseTo(4)
    expect(aug.gainedCount).toBe(2)
    expect(aug.lostYears).toBeCloseTo(2)
    expect(aug.lostCount).toBe(1)
    // A month with no activity is a real zero, not a blank.
    expect(rows[0].gainedCount).toBe(0)
    expect(rows[0].netYears).toBe(0)
    expect(rows[0].netDirection).toBe('flat')
  })

  it('splits the signed net into an unsigned magnitude + a direction', () => {
    // A signed cell would be neutralized into TEXT by the CSV formula-injection
    // guard (lib/formula-injection.ts has no numeric carve-out, by decision),
    // silently breaking any SUM over the column.
    const up = trendExportRows([gained('2026-08-02', 5)], [lost('2026-08-05', 2)], TODAY)
    const down = trendExportRows([gained('2026-08-02', 2)], [lost('2026-08-05', 5)], TODAY)
    const last = (r: ReturnType<typeof trendExportRows>) => r[r.length - 1]
    expect(last(up).netYears).toBeCloseTo(3)
    expect(last(up).netDirection).toBe('gain')
    expect(last(down).netYears).toBeCloseTo(3)   // magnitude, never -3
    expect(last(down).netDirection).toBe('loss')
    for (const r of [...up, ...down]) expect(r.netYears).toBeGreaterThanOrEqual(0)
  })

  it('treats a sub-0.05 net as flat, matching the tile readout', () => {
    const rows = trendExportRows([gained('2026-08-02', 1)], [lost('2026-08-05', 1.01)], TODAY)
    expect(rows[rows.length - 1].netDirection).toBe('flat')
  })

  it('exports the RAW figure for a clipped month and flags it', () => {
    // A mass-exit month the chart draws at its axis edge: 5,855 yrs against
    // neighbours of ~40 clears both the 4x gap and the 50-yr floor.
    const l = [
      lost('2026-05-15', 5855),
      lost('2026-06-15', 40),
      lost('2026-07-15', 35),
    ]
    const raw = trendSeries([], l, TODAY)
    const clip = clipTrendOutliers(raw)
    // Guard the premise — if clipping stopped firing here the assertions below
    // would pass vacuously.
    expect(clip.clipped.map(c => c.month)).toContain('2026-05')
    expect(clip.rows.find(r => r.month === '2026-05')!.lost).toBeLessThan(5855)

    const rows = trendExportRows([], l, TODAY)
    const may = rows.find(r => r.month === '2026-05')!
    expect(may.lostYears).toBeCloseTo(5855)   // the real figure, not the cap
    expect(may.clippedOnChart).toBe(true)
    expect(rows.find(r => r.month === '2026-06')!.clippedOnChart).toBe(false)
  })

  it('flags nothing when the series needs no clipping', () => {
    const rows = trendExportRows(
      [gained('2026-07-02', 3)],
      [lost('2026-06-05', 4), lost('2026-07-05', 5)],
      TODAY,
    )
    expect(rows.every(r => !r.clippedOnChart)).toBe(true)
  })
})
