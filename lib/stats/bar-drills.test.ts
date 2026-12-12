// The shared half of the five bar->drill mappings. The per-card rules are tested next to
// each mapping (lib/ci-stats/flow-bars.test.ts, lib/ci-stats/period-bars.test.ts,
// lib/uir-stats/__tests__); this is the behaviour they now all inherit.
import { describe, it, expect } from 'vitest'
import { seriesLabels, pinnedValue, withdrawnByTrail, seriesPeriodDrill } from './bar-drills'

type D = { key: string; value: string }
const B = '2026-08-17'

describe('seriesLabels', () => {
  it('builds the lookup from the series list, so the two cannot fall out of step', () => {
    expect(seriesLabels([
      { key: 'new', label: 'New', pick: () => 0 },
      { key: 'resolved', label: 'Resolved', pick: () => 0 },
    ])).toEqual({ new: 'New', resolved: 'Resolved' })
  })
})

describe('pinnedValue', () => {
  it('takes the FIRST match in trail order', () => {
    // The waterfall's three movement bars are mutually exclusive claims about one card:
    // read the other way round, `[bar=filed, status=approved]` answers 'approved' and
    // brings back a different set from the bar that was clicked.
    const trail: D[] = [{ key: 'bar', value: 'filed' }, { key: 'bar', value: 'approved' }]
    expect(pinnedValue(trail, 'bar')).toBe('filed')
  })
  it('is null when the key is absent', () => {
    expect(pinnedValue([{ key: 'bucket', value: B }] as D[], 'bar')).toBeNull()
  })
})

describe('withdrawnByTrail', () => {
  it('fires once ANY of the keys is present', () => {
    expect(withdrawnByTrail([{ key: 'status', value: 'approved' }] as D[], ['status', 'bar'])).toBe(true)
    expect(withdrawnByTrail([{ key: 'bar', value: 'filed' }] as D[], ['status', 'bar'])).toBe(true)
    expect(withdrawnByTrail([{ key: 'bucket', value: B }] as D[], ['status', 'bar'])).toBe(false)
    expect(withdrawnByTrail([] as D[], ['status', 'bar'])).toBe(false)
  })
})

describe('seriesPeriodDrill', () => {
  const call = (series: string, trail: D[] = [], terminal?: string[]) =>
    seriesPeriodDrill<D>({ seriesKey: 'bar', bucketKey: 'bucket', series, bucket: B, trail, terminal })

  it('is the series then the period at level 0 — in that order', () => {
    // The series step must come FIRST: it is what re-bases the row onto that series' own
    // date, so a period step ahead of it would be clamped on the wrong basis.
    expect(call('new')).toEqual([{ key: 'bar', value: 'new' }, { key: 'bucket', value: B }])
  })

  it('drops to the period alone once its own series is pinned', () => {
    expect(call('new', [{ key: 'bar', value: 'new' }])).toEqual([{ key: 'bucket', value: B }])
  })

  it('offers nothing for a DIFFERENT series once one is pinned', () => {
    // Its cohort is not inside the pinned one, so the click would widen the trail.
    expect(call('resolved', [{ key: 'bar', value: 'new' }])).toBeNull()
  })

  it('offers nothing at all beneath a terminal series', () => {
    // "Open at end" is a level at a boundary over the whole unbounded pile: its periods
    // would be one row per bucket of a ten-year window (measured: 3,651 day rows).
    expect(call('open', [{ key: 'bar', value: 'open' }], ['open'])).toBeNull()
    expect(call('new', [{ key: 'bar', value: 'open' }], ['open'])).toBeNull()
    // …but a terminal series is still offered from level 0, where the bar IS the control.
    expect(call('open', [], ['open'])).toEqual([{ key: 'bar', value: 'open' }, { key: 'bucket', value: B }])
  })

  it('ignores trail steps that are not the series key', () => {
    expect(call('new', [{ key: 'bucket', value: '2026-01-01' }]))
      .toEqual([{ key: 'bar', value: 'new' }, { key: 'bucket', value: B }])
  })
})
