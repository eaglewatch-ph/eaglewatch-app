// lib/ci-stats/flow-bars.test.ts — the flow card's bar → drill mapping.
import { describe, it, expect } from 'vitest'
import { FLOW_SERIES, FLOW_BAR_KEYS, FLOW_SERIES_LABEL, flowBarDrill, type FlowSeriesKey } from './flow-bars'
import { CI_CARD_BASIS } from './basis'
import { CI_DRILL_KEYS } from './view'

describe('flowBarDrill', () => {
  it('opens the marker and the period, marker FIRST, at level 0', () => {
    // seriesDrillHit resolves the first match in TRAIL order, so a period step ahead of
    // the marker would re-query the row on the card's default basis instead of the bar's.
    expect(flowBarDrill('resolved', '2026-08-17')).toEqual([
      { key: 'bar', value: 'resolved' },
      { key: 'bucket', value: '2026-08-17' },
    ])
  })

  it('drops the marker once a bar is already pinned — the list is that series already', () => {
    const trail = [{ key: 'bar', value: 'new' }] as const
    expect(flowBarDrill('new', '2026-08-17', [...trail])).toEqual([{ key: 'bucket', value: '2026-08-17' }])
  })

  it('offers nothing for a series the pinned trail is not on', () => {
    expect(flowBarDrill('resolved', '2026-08-17', [{ key: 'bar', value: 'new' }])).toBeNull()
  })

  it('is terminal under `open` — an as-of cohort has no period list to drill into', () => {
    for (const s of ['new', 'resolved', 'open'] as FlowSeriesKey[]) {
      expect(flowBarDrill(s, '2026-08-17', [{ key: 'bar', value: 'open' }])).toBeNull()
    }
  })

  it('is unaffected by an unrelated drill step', () => {
    expect(flowBarDrill('new', '2026-08-17', [{ key: 'det', value: 'd1' }])).toEqual([
      { key: 'bar', value: 'new' },
      { key: 'bucket', value: '2026-08-17' },
    ])
  })
})

describe('the flow series declarations stay in step', () => {
  it('names the same three series, with the same labels, as the basis spec', () => {
    // basis.ts declares WHICH DATE each series is re-queried on; this module declares what
    // a click on it opens. They are different concerns on the same three series, and a
    // series added to one and not the other is a bar with a drill and no basis (or the
    // reverse), which is the shape #1138 was opened to fix.
    const spec = CI_CARD_BASIS.flow
    expect(spec.kind).toBe('flow')
    const declared = spec.kind === 'flow' ? (spec.seriesDrill ?? []) : []
    expect(declared.map((d) => d.value)).toEqual(FLOW_SERIES.map((s) => s.key))
    expect(declared.map((d) => d.label)).toEqual(FLOW_SERIES.map((s) => s.label))
    for (const d of declared) expect(d.key).toBe('bar')
  })

  it('keeps `bar` a parseable drill key, or the marker is dropped on the way back from the URL', () => {
    expect(CI_DRILL_KEYS).toContain('bar')
  })

  it('draws only the two flow series that are bars — `open` is the line', () => {
    expect([...FLOW_BAR_KEYS]).toEqual(['new', 'resolved'])
    expect(FLOW_BAR_KEYS as readonly string[]).not.toContain('open')
  })

  it('exposes every series label for the breadcrumb', () => {
    expect(FLOW_SERIES_LABEL).toEqual({ new: 'New', resolved: 'Resolved', open: 'Open at end' })
  })
})
