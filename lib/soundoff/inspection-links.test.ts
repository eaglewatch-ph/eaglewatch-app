import { describe, it, expect } from 'vitest'
import {
  storeInspectionHref,
  combinedInspectionHref,
  perClientInspectionHrefs,
  averageScore,
  scoreBand,
  visitAfterDutyEnd,
  type InspectionStoreBucket,
  type DutyWindow,
} from './inspection-links'

import { INSPECTION_LIST_PATH, INSPECTION_DETAIL_BASE } from './soundoff-inspection-routes'
const MCDO_LIST = INSPECTION_LIST_PATH.mcdo
const PS_LIST = INSPECTION_LIST_PATH.planet_sports
const MCDO_DETAIL = INSPECTION_DETAIL_BASE.mcdo
const PS_DETAIL = INSPECTION_DETAIL_BASE.planet_sports

const WIN: DutyWindow = {
  saId: 'sa-1',
  fromIso: '2026-06-06T11:32:00Z',
  toIso: '2026-06-06T20:00:00Z',
}

// Spread `p` over defaults so an explicitly-passed `null` survives (using `??`
// here would clobber an intentional null back to the default).
function bucket(p: Partial<InspectionStoreBucket>): InspectionStoreBucket {
  return {
    name: 'Mcdo Angeles',
    count: 1,
    storeId: 'det-1',
    client: 'mcdo',
    singleInspectionId: null,
    avgScore: null,
    visitedAfterEnd: 0,
    ...p,
  }
}

// Parse a returned href so assertions don't depend on param ordering/encoding.
function parse(href: string) {
  const u = new URL(href, 'http://x')
  return { path: u.pathname, q: u.searchParams }
}

describe('storeInspectionHref', () => {
  it('returns null for an unassigned bucket with several reports (no store to scope by)', () => {
    expect(
      storeInspectionHref(bucket({ storeId: null, client: 'mcdo', count: 3, singleInspectionId: null }), WIN),
    ).toBeNull()
  })

  it('links an unassigned single report straight to its detail page (no storeId needed)', () => {
    expect(
      storeInspectionHref(bucket({ storeId: null, client: 'mcdo', count: 1, singleInspectionId: 'insp-u' }), WIN),
    ).toBe(`${MCDO_DETAIL}/insp-u`)
  })

  it('returns null when the bucket has no client', () => {
    expect(storeInspectionHref(bucket({ client: null }), WIN)).toBeNull()
  })

  it('links straight to the report detail when there is exactly one (McDo base)', () => {
    const href = storeInspectionHref(
      bucket({ client: 'mcdo', count: 1, singleInspectionId: 'insp-9' }),
      WIN,
    )
    expect(href).toBe(`${MCDO_DETAIL}/insp-9`)
  })

  it('uses the Planet Sports base for a PS store detail link', () => {
    const href = storeInspectionHref(
      bucket({ client: 'planet_sports', singleInspectionId: 'insp-7' }),
      WIN,
    )
    expect(href).toBe(`${PS_DETAIL}/insp-7`)
  })

  it('falls back to a store-scoped list when there are multiple reports', () => {
    const href = storeInspectionHref(
      bucket({ client: 'mcdo', count: 3, storeId: 'det-42', singleInspectionId: null }),
      WIN,
    )
    const { path, q } = parse(href!)
    expect(path).toBe(MCDO_LIST)
    expect(q.get('sa_id')).toBe('sa-1')
    expect(q.get('from')).toBe(WIN.fromIso)
    expect(q.get('to')).toBe(WIN.toIso)
    expect(q.get('store_id')).toBe('det-42')
  })

  it('omits `to` when the duty window is still open (toIso null)', () => {
    const href = storeInspectionHref(
      bucket({ client: 'planet_sports', count: 2, storeId: 'ps-5', singleInspectionId: null }),
      { ...WIN, toIso: null },
    )
    const { path, q } = parse(href!)
    expect(path).toBe(PS_LIST)
    expect(q.has('to')).toBe(false)
    expect(q.get('store_id')).toBe('ps-5')
  })
})

describe('combinedInspectionHref', () => {
  it('links to the single client list when every bucket is that client', () => {
    const href = combinedInspectionHref(
      [bucket({ client: 'mcdo', storeId: 'a' }), bucket({ client: 'mcdo', storeId: 'b' })],
      WIN,
    )
    const { path, q } = parse(href!)
    expect(path).toBe(MCDO_LIST)
    expect(q.get('sa_id')).toBe('sa-1')
    expect(q.get('from')).toBe(WIN.fromIso)
    expect(q.get('to')).toBe(WIN.toIso)
    expect(q.has('store_id')).toBe(false)
  })

  it('works for an all-unassigned single-client duty (regression guard for point A)', () => {
    const href = combinedInspectionHref(
      [bucket({ storeId: null, client: 'mcdo', count: 2, singleInspectionId: null })],
      WIN,
    )
    expect(parse(href!).path).toBe(MCDO_LIST)
  })

  it('works when an unassigned bucket sits alongside assigned ones of the same client', () => {
    const href = combinedInspectionHref(
      [
        bucket({ storeId: 'det-1', client: 'mcdo' }),
        bucket({ storeId: null, client: 'mcdo', count: 1, singleInspectionId: 'x' }),
      ],
      WIN,
    )
    expect(parse(href!).path).toBe(MCDO_LIST)
  })

  it('returns null for a mixed McDo + Planet Sports duty', () => {
    const href = combinedInspectionHref(
      [bucket({ client: 'mcdo', storeId: 'a' }), bucket({ client: 'planet_sports', storeId: 'b' })],
      WIN,
    )
    expect(href).toBeNull()
  })

  it('returns null when no bucket has a linkable client', () => {
    expect(combinedInspectionHref([bucket({ client: null, storeId: null })], WIN)).toBeNull()
    expect(combinedInspectionHref([], WIN)).toBeNull()
  })

  it('uses the Planet Sports base for an all-PS duty', () => {
    const href = combinedInspectionHref(
      [bucket({ client: 'planet_sports', storeId: 'ps-1' })],
      WIN,
    )
    expect(parse(href!).path).toBe(PS_LIST)
  })
})

describe('perClientInspectionHrefs', () => {
  it('returns one entry per client, McDo first then Planet Sports, with summed counts', () => {
    // PS bucket listed first: the order must come from the client, not the input.
    const out = perClientInspectionHrefs(
      [
        bucket({ client: 'planet_sports', storeId: 'ps-1', count: 2 }),
        bucket({ client: 'mcdo', storeId: 'a', count: 1 }),
        bucket({ client: 'mcdo', storeId: 'b', count: 2 }),
      ],
      WIN,
    )
    expect(out.map((e) => [e.client, e.count])).toEqual([
      ['mcdo', 3],
      ['planet_sports', 2],
    ])
    const mcdo = parse(out[0].href)
    expect(mcdo.path).toBe(MCDO_LIST)
    expect(mcdo.q.get('sa_id')).toBe('sa-1')
    expect(mcdo.q.get('from')).toBe(WIN.fromIso)
    expect(mcdo.q.get('to')).toBe(WIN.toIso)
    expect(mcdo.q.has('store_id')).toBe(false)
    expect(parse(out[1].href).path).toBe(PS_LIST)
  })

  it('returns a single entry for a single-client duty, equal to combinedInspectionHref', () => {
    const buckets = [bucket({ client: 'mcdo', storeId: 'a', count: 2 }), bucket({ client: 'mcdo', storeId: null, count: 1 })]
    const out = perClientInspectionHrefs(buckets, WIN)
    expect(out).toHaveLength(1)
    expect(out[0].count).toBe(3)
    expect(out[0].href).toBe(combinedInspectionHref(buckets, WIN))
  })

  it('returns [] when nothing is linkable', () => {
    expect(perClientInspectionHrefs([bucket({ client: null, storeId: null })], WIN)).toEqual([])
    expect(perClientInspectionHrefs([], WIN)).toEqual([])
  })

  it('ignores client: null buckets (neither an entry nor a count)', () => {
    const out = perClientInspectionHrefs(
      [
        bucket({ client: 'mcdo', storeId: 'a', count: 1 }),
        bucket({ client: null, storeId: null, count: 5 }),
        bucket({ client: 'planet_sports', storeId: 'ps-1', count: 1 }),
      ],
      WIN,
    )
    expect(out.map((e) => [e.client, e.count])).toEqual([
      ['mcdo', 1],
      ['planet_sports', 1],
    ])
  })
})

describe('averageScore', () => {
  it('returns null for an empty list', () => {
    expect(averageScore([])).toBeNull()
  })

  it('returns null when every score is null (all reports unscored)', () => {
    expect(averageScore([null, null])).toBeNull()
  })

  it('ignores nulls and averages only the scored reports', () => {
    expect(averageScore([4, null, 2])).toBe(3)
  })

  it('returns the single value for one scored report', () => {
    expect(averageScore([4.6])).toBe(4.6)
    expect(averageScore([3])).toBe(3)
  })

  it('averages multiple scores', () => {
    expect(averageScore([4, 3, 2])).toBe(3)
    expect(averageScore([5, 4])).toBe(4.5)
  })

  it('rounds to one decimal place', () => {
    // (4 + 4 + 3) / 3 = 3.666… -> 3.7
    expect(averageScore([4, 4, 3])).toBe(3.7)
    // (5 + 4 + 4) / 3 = 4.333… -> 4.3
    expect(averageScore([5, 4, 4])).toBe(4.3)
  })
})

describe('scoreBand', () => {
  it('returns "none" for null (unscored)', () => {
    expect(scoreBand(null)).toBe('none')
  })

  it('returns "green" at and above 4', () => {
    expect(scoreBand(4)).toBe('green')
    expect(scoreBand(4.0)).toBe('green')
    expect(scoreBand(5)).toBe('green')
  })

  it('returns "amber" from 3 up to (but not including) 4', () => {
    expect(scoreBand(3)).toBe('amber')
    expect(scoreBand(3.9)).toBe('amber')
    expect(scoreBand(3.99)).toBe('amber')
  })

  it('returns "red" below 3', () => {
    expect(scoreBand(2.99)).toBe('red')
    expect(scoreBand(1)).toBe('red')
    expect(scoreBand(0)).toBe('red')
  })
})

describe('visitAfterDutyEnd', () => {
  const END = '2026-10-05T10:00:00.250000+00:00'
  const dated = (inspected_at: string) => ({ visit_date: '2026-10-05', inspected_at, submitted_at: '2026-10-09T00:00:00+00:00' })

  it('a dated visit after the End is flagged, even when filed long after', () => {
    expect(visitAfterDutyEnd(dated('2026-10-05T11:00:00+00:00'), END)).toBe(true)
  })
  it('a visit exactly at the End is not (strictly after)', () => {
    expect(visitAfterDutyEnd(dated('2026-10-05T10:00:00.250000+00:00'), END)).toBe(false)
    expect(visitAfterDutyEnd(dated('2026-10-05T10:00:00.25+00:00'), END)).toBe(false)
  })
  it('compares microseconds, not whole seconds or strings', () => {
    expect(visitAfterDutyEnd(dated('2026-10-05T10:00:00.250001+00:00'), END)).toBe(true)
    expect(visitAfterDutyEnd(dated('2026-10-05T10:00:00.249999+00:00'), END)).toBe(false)
    // offset spelling differs from the End's: still the same instant
    expect(visitAfterDutyEnd(dated('2026-10-05T18:00:00.250000+08:00'), END)).toBe(false)
  })
  it('a visit during the duty is not flagged', () => {
    expect(visitAfterDutyEnd(dated('2026-10-05T04:00:00+00:00'), END)).toBe(false)
  })
  it('a duty with no End never flags', () => {
    expect(visitAfterDutyEnd(dated('2027-01-01T00:00:00+00:00'), null)).toBe(false)
  })
  it('an undated legacy report (visit_date null) never flags, however late it was filed', () => {
    expect(visitAfterDutyEnd({ visit_date: null, inspected_at: '2026-10-05T11:00:00+00:00', submitted_at: '2026-10-05T11:00:00+00:00' }, END)).toBe(false)
    expect(visitAfterDutyEnd({ submitted_at: '2026-10-05T11:00:00+00:00' }, END)).toBe(false)
  })
})
