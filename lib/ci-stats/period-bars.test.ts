// The rules in lib/ci-stats/period-bars.ts that decide which bar is a control.
//
// Every `null` below is a bar that would otherwise open a cohort DIFFERENT from the one it
// draws — the defect class this module exists to prevent — so each case names the reason
// rather than just the expectation.
import { readFileSync } from 'node:fs'
import { describe, it, expect } from 'vitest'
import { OTHER_TYPE_KEY, type CiStatsResult } from './types'
import {
  periodBarDrill, periodSeries, pinnedPeriodKey, parsePeriodMode, cctvPeriodBarDrill, effortBarDrill,
  PERIOD_MODES, DEFAULT_PERIOD_MODE, PERIOD_MODE_PARAM, PERIOD_CLIENT_CAP, CCTV_PERIOD_SERIES, CCTV_PERIOD_LABEL,
  type PeriodMode, type PeriodSeriesData,
} from './period-bars'

const B = '2026-08-17'
const B2 = '2026-08-24'
const MCDO = '68b884c5-3658-43e8-b386-bbe68c14022e'
const JOLLI = '11111111-2222-3333-4444-555555555555'

const DATA: PeriodSeriesData = {
  series_stage: [
    { bucket: B, stage: 'open', n: 4 }, { bucket: B, stage: 'resolved', n: 2 }, { bucket: B, stage: 'emailed', n: 1 },
    { bucket: B2, stage: 'open', n: 3 },
  ],
  series_risk: [{ bucket: B, risk: 'red', n: 5 }, { bucket: B2, risk: 'green', n: 2 }],
  series_type: [
    { bucket: B, type: 'Theft', risk: 'red', n: 3 }, { bucket: B, type: 'Vandalism', risk: 'green', n: 1 },
    { bucket: B2, type: 'Theft', risk: 'red', n: 2 },
  ],
  series_area: [{ bucket: B, area: 'NCR', n: 4 }, { bucket: B, area: 'Unknown', n: 1 }],
  series_client: [
    { bucket: B, client: 'McDonalds', client_id: MCDO, n: 6 },
    { bucket: B, client: 'Unknown', client_id: null, n: 1 },
    { bucket: B2, client: 'McDonalds', client_id: MCDO, n: 3 },
  ],
  type_totals: [
    { type: 'Theft', risk: 'red', n: 5 }, { type: 'Vandalism', risk: 'green', n: 1 },
    { type: 'A', risk: 'none', n: 1 }, { type: 'B', risk: 'none', n: 1 },
    { type: 'C', risk: 'none', n: 1 }, { type: 'D', risk: 'none', n: 1 },
    // The seventh — folded into the residual, never a stack key of its own.
    { type: 'E', risk: 'none', n: 1 },
  ],
}
const stackFor = (mode: PeriodMode, data: PeriodSeriesData = DATA) => periodSeries(mode, data)

describe('the split reaches the drawer through the URL', () => {
  it('is carried in a param CiStatsDashboard spells out literally', () => {
    // The dashboard writes `q.set('split', …)` rather than reading this constant, because
    // lint:shallow-params cannot classify a computed key — see the comment there. This is
    // what stops the two spellings drifting apart.
    expect(PERIOD_MODE_PARAM).toBe('split')
    const dash = readFileSync('app/dashboard/reports/securityassistant/critical-incident/stats/CiStatsDashboard.tsx', 'utf8')
    expect(dash).toContain("q.set('" + PERIOD_MODE_PARAM + "', m)")
    expect(dash).toContain("parsePeriodMode(q.get('" + PERIOD_MODE_PARAM + "'))")
  })

  it('parses the five modes and falls back to the default on anything else', () => {
    for (const m of PERIOD_MODES) expect(parsePeriodMode(m)).toBe(m)
    for (const junk of [null, undefined, '', 'stages', 'CLIENT', 'javascript:x']) {
      expect(parsePeriodMode(junk)).toBe(DEFAULT_PERIOD_MODE)
    }
  })
})

describe('periodSeries — the one derivation the chart and the drawer share', () => {
  it('pivots every mode into one row per bucket, zero-filled', () => {
    for (const mode of PERIOD_MODES) {
      const s = stackFor(mode)
      expect(s.mode, mode).toBe(mode)
      expect(s.keys.length, `${mode} has no stack keys`).toBeGreaterThan(0)
      for (const row of s.rows) for (const k of s.keys) {
        expect(typeof row[k], `${mode}.${k} is not a number`).toBe('number')
      }
    }
  })

  it('sums each slice to the figure the bar draws', () => {
    const s = stackFor('stage')
    expect(s.rows.find((r) => r.bucket === B)!.open).toBe(4)
    expect(s.rows.find((r) => r.bucket === B2)!.resolved).toBe(0)
    expect(s.keys).toEqual(['open', 'resolved', 'emailed'])
    expect(s.label('resolved')).toBe('Resolved, awaiting email')
  })

  it('folds everything past the top six types into the residual', () => {
    const s = stackFor('type')
    expect(s.keys).toHaveLength(7)
    expect(s.keys.at(-1)).toBe(OTHER_TYPE_KEY)
    expect(s.label(OTHER_TYPE_KEY)).toBe('Other')
    // 'E' is the seventh type; its incidents are counted, under the residual key.
    expect(s.keys).not.toContain('E')
  })

  it('keys the client stack by NAME and carries the id the filter needs', () => {
    const s = stackFor('client')
    expect(s.keys).toEqual(['McDonalds', 'Unknown'])
    expect(s.value('McDonalds')).toBe(MCDO)
    // The bar counts incidents with no site at all — there is no client to filter to.
    expect(s.value('Unknown')).toBeNull()
  })

  it('caps the client stack by VOLUME and folds the tail into one residual', () => {
    // #1149's defect: uncapped, the chart's seven-colour palette wrapped and the eighth
    // client drew in the first client's colour. The cap lives in the derivation, not the
    // chart, so the drawer buckets the tail the same way — otherwise the two would
    // disagree about which clients exist.
    const many = []
    for (let i = 0; i < 9; i++) many.push({ bucket: B, client: 'C' + i, client_id: 'id-' + i, n: 100 - i })
    const s = stackFor('client', { ...DATA, series_client: many })
    expect(s.keys).toHaveLength(PERIOD_CLIENT_CAP + 1)
    // Ranked by volume, so the busiest six are named and C6..C8 are the tail.
    expect(s.keys.slice(0, PERIOD_CLIENT_CAP)).toEqual(['C0', 'C1', 'C2', 'C3', 'C4', 'C5'])
    expect(s.keys.at(-1)).toBe(OTHER_TYPE_KEY)
    expect(s.label(OTHER_TYPE_KEY)).toBe('Other clients')
    // The residual carries the tail's incidents…
    expect(s.rows[0][OTHER_TYPE_KEY]).toBe(94 + 93 + 92)
    // …and is NOT a control: no single client= filter selects a browser-made bucket.
    expect(s.value(OTHER_TYPE_KEY)).toBeNull()
    expect(periodBarDrill(s, OTHER_TYPE_KEY, B, { basis: 'incident' })).toBeNull()
    expect(periodBarDrill(s, 'C0', B, { basis: 'incident' }))
      .toEqual([{ key: 'client', value: 'id-0' }, { key: 'bucket', value: B }])
  })

  it('does not add a residual when every client fits', () => {
    const s = stackFor('client')
    expect(s.keys).not.toContain(OTHER_TYPE_KEY)
    expect(s.keys).toEqual(['McDonalds', 'Unknown'])
  })

  it('withdraws a client NAME that does not resolve to exactly one id', () => {
    // Two client rows sharing a name is not one cohort. The grouping keeps them apart
    // (migration 20260915160000 groups by client_id as well), so the stack sums them for
    // the picture and refuses to guess which one a click meant.
    const s = stackFor('client', { ...DATA, series_client: [
      { bucket: B, client: 'Shared', client_id: MCDO, n: 2 },
      { bucket: B, client: 'Shared', client_id: JOLLI, n: 3 },
    ] })
    expect(s.rows.find((r) => r.bucket === B)!.Shared).toBe(5)
    expect(s.value('Shared')).toBeNull()
  })
})

describe('period card — a stacked segment drills its slice AND its period', () => {
  it('drills the mode filter first, then the bucket', () => {
    expect(periodBarDrill(stackFor('stage'), 'open', B, { basis: 'incident' }))
      .toEqual([{ key: 'stage', value: 'open' }, { key: 'bucket', value: B }])
    expect(periodBarDrill(stackFor('risk'), 'red', B, { basis: 'incident' }))
      .toEqual([{ key: 'risk', value: 'red' }, { key: 'bucket', value: B }])
    expect(periodBarDrill(stackFor('type'), 'Theft', B, { basis: 'incident' }))
      .toEqual([{ key: 'type', value: 'Theft' }, { key: 'bucket', value: B }])
    expect(periodBarDrill(stackFor('area'), 'NCR', B, { basis: 'incident' }))
      .toEqual([{ key: 'area', value: 'NCR' }, { key: 'bucket', value: B }])
  })

  it('drills a client by its UUID, never by the name on the legend', () => {
    // The whole reason this mode had no controls until the RPC emitted the id: the
    // `client` param takes a uuid, and `client=McDonalds` is a cast error, not a cohort.
    expect(periodBarDrill(stackFor('client'), 'McDonalds', B, { basis: 'incident' }))
      .toEqual([{ key: 'client', value: MCDO }, { key: 'bucket', value: B }])
    expect(periodBarDrill(stackFor('client'), 'Unknown', B, { basis: 'incident' })).toBeNull()
  })

  it('offers nothing for the type residual — "Other" is folded in the browser, not filtered', () => {
    expect(periodBarDrill(stackFor('type'), OTHER_TYPE_KEY, B, { basis: 'incident' })).toBeNull()
    // …while a real type in the same mode still drills.
    expect(periodBarDrill(stackFor('type'), 'Theft', B, { basis: 'incident' })).not.toBeNull()
  })

  it('offers nothing for area "Unknown" — the bar counts sites with NO area', () => {
    // `series_area` groups by coalesce(area, 'Unknown'); the filter is `area = v_area`,
    // so this value matches the literal string and finds nothing.
    expect(periodBarDrill(stackFor('area'), 'Unknown', B, { basis: 'incident' })).toBeNull()
  })

  it('withdraws a stage the page basis cannot express', () => {
    // allowedStages('emailed') is ['emailed'] — viewParams would intersect this to the
    // empty set and then RESTORE every allowed stage, so the drill would open the card's
    // whole cohort while claiming to be one stage. That is the "Open · 0 opened 58 rows"
    // defect #1132 closed on the lag card.
    const s = stackFor('stage')
    expect(periodBarDrill(s, 'open', B, { basis: 'emailed' })).toBeNull()
    expect(periodBarDrill(s, 'emailed', B, { basis: 'emailed' }))
      .toEqual([{ key: 'stage', value: 'emailed' }, { key: 'bucket', value: B }])
    // 'resolved' basis allows resolved + emailed, and nothing else.
    expect(periodBarDrill(s, 'resolved', B, { basis: 'resolved' })).not.toBeNull()
    expect(periodBarDrill(s, 'open', B, { basis: 'resolved' })).toBeNull()
  })

  it('withdraws once the trail already pins that key', () => {
    const trail = [{ key: 'stage' as const, value: 'open' }]
    expect(periodBarDrill(stackFor('stage'), 'resolved', B, { basis: 'incident', trail })).toBeNull()
    // A different mode's key is untouched by it.
    expect(periodBarDrill(stackFor('risk'), 'red', B, { basis: 'incident', trail })).not.toBeNull()
  })
})

describe('pinnedPeriodKey — which slice the drawer is already narrowed to', () => {
  it('reads the trail back to a stack key', () => {
    expect(pinnedPeriodKey(stackFor('stage'), [{ key: 'stage', value: 'resolved' }])).toBe('resolved')
    expect(pinnedPeriodKey(stackFor('stage'), [])).toBeNull()
    // Another mode's key is not this stack's.
    expect(pinnedPeriodKey(stackFor('stage'), [{ key: 'risk', value: 'red' }])).toBeNull()
  })

  it('matches a client trail on the uuid, because that is what the trail carries', () => {
    expect(pinnedPeriodKey(stackFor('client'), [{ key: 'client', value: MCDO }])).toBe('McDonalds')
    // A client outside this window's stack pins nothing here.
    expect(pinnedPeriodKey(stackFor('client'), [{ key: 'client', value: JOLLI }])).toBeNull()
  })
})

describe('cctv_period card — two independent counts, each its own filter', () => {
  it('names its series the way the legend does', () => {
    expect(CCTV_PERIOD_SERIES.map((s) => s.key)).toEqual(['requested', 'given'])
    expect(CCTV_PERIOD_LABEL).toEqual({ requested: 'Requested', given: 'Given to police' })
  })

  it('picks the same figure the bar draws', () => {
    const b = { bucket: B, requested: 9, given: 4 }
    expect(CCTV_PERIOD_SERIES.map((s) => s.pick(b))).toEqual([9, 4])
  })

  it('drills the series then the period at level 0', () => {
    expect(cctvPeriodBarDrill('requested', B))
      .toEqual([{ key: 'cctv', value: 'requested' }, { key: 'bucket', value: B }])
    expect(cctvPeriodBarDrill('given', B))
      .toEqual([{ key: 'cctv', value: 'given' }, { key: 'bucket', value: B }])
  })

  it('drops to the period alone once its own series is pinned, and withdraws the other', () => {
    const trail = [{ key: 'cctv' as const, value: 'requested' }]
    expect(cctvPeriodBarDrill('requested', B, trail)).toEqual([{ key: 'bucket', value: B }])
    // 'given' is not a subset of 'requested' — its cohort is not inside this one, so
    // offering it here would widen the trail rather than narrow it.
    expect(cctvPeriodBarDrill('given', B, trail)).toBeNull()
  })
})

describe('effort card — a period, always', () => {
  it('drills the bucket', () => {
    expect(effortBarDrill(B)).toEqual([{ key: 'bucket', value: B }])
  })
})

// A type-level control: `PeriodSeriesData` must stay a subset of the real result, so a
// renamed key in CiStatsResult breaks here rather than at runtime in the drawer.
const _dataIsPartOfTheResult: (r: CiStatsResult) => PeriodSeriesData = (r) => r
void _dataIsPartOfTheResult
