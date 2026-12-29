import { describe, test, expect } from 'vitest'
import {
  parseReviewFilters,
  serializeReviewFilters,
  matchesReviewFilter,
  sortByAbsExcessDesc,
  defaultReviewFilters,
  type ReviewFilters,
  type ReviewRowForFilter,
} from '@/lib/allowance/review-filters'

// A FIXED day, deliberately not the live clock: the module takes `today` as a
// parameter, so these assertions must hold on any real date.
const TODAY = '2031-03-09'
const DEFAULT_REVIEW_FILTERS = defaultReviewFilters(TODAY)

describe('parseReviewFilters', () => {
  test('empty searchParams produces default filters', () => {
    expect(parseReviewFilters({}, TODAY)).toEqual(DEFAULT_REVIEW_FILTERS)
  })

  test('parses tab=by-client', () => {
    expect(parseReviewFilters({ tab: 'by-client' }, TODAY).tab).toBe('by-client')
  })

  test('unknown tab falls back to by-supervisor', () => {
    expect(parseReviewFilters({ tab: 'garbage' }, TODAY).tab).toBe('by-supervisor')
  })

  test('parses client uuid', () => {
    const f = parseReviewFilters({ client: 'aaa11111-bbbb-cccc-dddd-eeeeeeeeeeee' }, TODAY)
    expect(f.clientId).toBe('aaa11111-bbbb-cccc-dddd-eeeeeeeeeeee')
  })

  test('parses city verbatim', () => {
    expect(parseReviewFilters({ city: 'Quezon City' }, TODAY).city).toBe('Quezon City')
  })

  test('parses position short code DC/ADC/SIC/SA', () => {
    expect(parseReviewFilters({ position: 'DC' }, TODAY).position).toBe('Detachment Commander')
    expect(parseReviewFilters({ position: 'ADC' }, TODAY).position).toBe('Assistant Detachment Commander')
    expect(parseReviewFilters({ position: 'SIC' }, TODAY).position).toBe('Supervisor Reliever')
    expect(parseReviewFilters({ position: 'SA' }, TODAY).position).toBe('Security Assistant')
  })

  test('unknown position falls back to null (no filter)', () => {
    expect(parseReviewFilters({ position: 'XYZ' }, TODAY).position).toBeNull()
  })

  test('nonzero defaults to true; "0" disables', () => {
    expect(parseReviewFilters({}, TODAY).nonzeroOnly).toBe(true)
    expect(parseReviewFilters({ nonzero: '0' }, TODAY).nonzeroOnly).toBe(false)
    expect(parseReviewFilters({ nonzero: '1' }, TODAY).nonzeroOnly).toBe(true)
  })

  test('parses asOf YYYY-MM-DD', () => {
    expect(parseReviewFilters({ asOf: '2026-05-21' }, TODAY).asOf).toBe('2026-05-21')
  })

  test('invalid asOf falls back to today PHT', () => {
    expect(parseReviewFilters({ asOf: 'not-a-date' }, TODAY).asOf).toBe(TODAY)
  })

  // The database refuses a date that does not exist, so a hand-edited link took the whole review down.
  test('a date that does not exist falls back to today PHT', () => {
    expect(parseReviewFilters({ asOf: '2026-02-31' }, TODAY).asOf).toBe(TODAY)
    expect(parseReviewFilters({ asOf: '2026-13-01' }, TODAY).asOf).toBe(TODAY)
    expect(parseReviewFilters({ asOf: '2028-02-29' }, TODAY).asOf).toBe('2028-02-29')
  })
})

describe('serializeReviewFilters', () => {
  test('default filters serialize to empty params', () => {
    expect(serializeReviewFilters(DEFAULT_REVIEW_FILTERS, TODAY)).toEqual({})
  })

  test('round-trips through parse', () => {
    const original: ReviewFilters = {
      tab: 'by-client',
      clientId: 'aaa11111-bbbb-cccc-dddd-eeeeeeeeeeee',
      city: 'Quezon City',
      position: 'Detachment Commander',
      nonzeroOnly: false,
      asOf: '2026-05-15',
    }
    const params = serializeReviewFilters(original, TODAY)
    expect(parseReviewFilters(params, TODAY)).toEqual(original)
  })
})

describe('matchesReviewFilter', () => {
  const baseRow: ReviewRowForFilter = {
    client_id: 'client-1',
    city: 'Quezon City',
    position: 'Detachment Commander',
    excess_lacking: 500,
  }

  test('client mismatch excludes row', () => {
    const filter = { ...DEFAULT_REVIEW_FILTERS, clientId: 'client-2' }
    expect(matchesReviewFilter(baseRow, filter)).toBe(false)
  })

  test('city case-insensitive substring match', () => {
    const filter = { ...DEFAULT_REVIEW_FILTERS, city: 'quezon' }
    expect(matchesReviewFilter(baseRow, filter)).toBe(true)
  })

  test('position mismatch excludes', () => {
    const filter = { ...DEFAULT_REVIEW_FILTERS, position: 'Security Assistant' as const }
    expect(matchesReviewFilter(baseRow, filter)).toBe(false)
  })

  test('nonzeroOnly excludes rows with excess_lacking = 0', () => {
    expect(matchesReviewFilter({ ...baseRow, excess_lacking: 0 }, DEFAULT_REVIEW_FILTERS)).toBe(false)
  })

  test('nonzeroOnly excludes rows with null excess_lacking', () => {
    expect(matchesReviewFilter({ ...baseRow, excess_lacking: null }, DEFAULT_REVIEW_FILTERS)).toBe(false)
  })

  test('nonzeroOnly=false keeps zero / null rows', () => {
    const filter = { ...DEFAULT_REVIEW_FILTERS, nonzeroOnly: false }
    expect(matchesReviewFilter({ ...baseRow, excess_lacking: 0 }, filter)).toBe(true)
    expect(matchesReviewFilter({ ...baseRow, excess_lacking: null }, filter)).toBe(true)
  })

  test('default filter (all nulls + nonzero=true) keeps non-zero rows of any client/city/position', () => {
    expect(matchesReviewFilter(baseRow, DEFAULT_REVIEW_FILTERS)).toBe(true)
  })
})

describe('sortByAbsExcessDesc', () => {
  test('sorts by absolute value of excess_lacking, descending', () => {
    const rows = [
      { id: 'a', excess_lacking: 100 },
      { id: 'b', excess_lacking: -500 },
      { id: 'c', excess_lacking: 250 },
      { id: 'd', excess_lacking: -50 },
    ]
    const sorted = sortByAbsExcessDesc(rows)
    expect(sorted.map((r) => r.id)).toEqual(['b', 'c', 'a', 'd'])
  })

  test('nulls sort last', () => {
    const rows = [
      { id: 'a', excess_lacking: null },
      { id: 'b', excess_lacking: 100 },
      { id: 'c', excess_lacking: null },
    ]
    const sorted = sortByAbsExcessDesc(rows)
    expect(sorted.map((r) => r.id)).toEqual(['b', 'a', 'c'])
  })

  test('does not mutate input', () => {
    const rows = [
      { id: 'a', excess_lacking: 100 },
      { id: 'b', excess_lacking: -500 },
    ]
    const before = [...rows]
    sortByAbsExcessDesc(rows)
    expect(rows).toEqual(before)
  })
})
