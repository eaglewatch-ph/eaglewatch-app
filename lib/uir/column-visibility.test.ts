// lib/uir/column-visibility.test.ts
import { describe, it, expect } from 'vitest'
import {
  UIR_HIDEABLE_COLUMNS,
  UIR_HIDEABLE_IDS,
  parseHiddenPref,
  serializeHiddenPref,
  visibleColSpan,
} from './column-visibility'

describe('UIR_HIDEABLE_COLUMNS', () => {
  it('contains exactly 6 hideable columns in the spec order', () => {
    expect(UIR_HIDEABLE_COLUMNS.map((c) => c.id)).toEqual([
      'detachment',
      'incident_type',
      'sa',
      'submitted',
      'incident',
      'status',
    ])
  })

  it('has human-readable labels', () => {
    expect(UIR_HIDEABLE_COLUMNS.map((c) => c.label)).toEqual([
      'Detachment',
      'Incident Type',
      'SA',
      'Submitted',
      'Incident',
      'Status',
    ])
  })
})

describe('UIR_HIDEABLE_IDS', () => {
  it('matches the ids in UIR_HIDEABLE_COLUMNS', () => {
    expect(UIR_HIDEABLE_IDS).toEqual(UIR_HIDEABLE_COLUMNS.map((c) => c.id))
  })
})

describe('parseHiddenPref', () => {
  it('happy path: parses a valid array of hideable ids', () => {
    expect(parseHiddenPref(JSON.stringify(['detachment', 'sa']), UIR_HIDEABLE_IDS))
      .toEqual(['detachment', 'sa'])
  })

  it('filters unknown ids (bogus) and non-hideable mandatory ids (guard)', () => {
    expect(parseHiddenPref('["detachment","bogus","guard"]', UIR_HIDEABLE_IDS))
      .toEqual(['detachment'])
  })

  it('filters non-hideable ids that happen to be valid column ids elsewhere', () => {
    // 'guard' is a real column but NOT hideable — must be dropped
    expect(parseHiddenPref('["guard","risk","status"]', UIR_HIDEABLE_IDS))
      .toEqual(['status'])
  })

  it('dedups preserving first-seen order', () => {
    expect(parseHiddenPref('["sa","sa","detachment","sa"]', UIR_HIDEABLE_IDS))
      .toEqual(['sa', 'detachment'])
  })

  it('garbage string → []', () => {
    expect(parseHiddenPref('not json', UIR_HIDEABLE_IDS)).toEqual([])
  })

  it('non-array JSON → []', () => {
    expect(parseHiddenPref('{"x":1}', UIR_HIDEABLE_IDS)).toEqual([])
  })

  it('null → []', () => {
    expect(parseHiddenPref(null, UIR_HIDEABLE_IDS)).toEqual([])
  })

  it('empty string → []', () => {
    expect(parseHiddenPref('', UIR_HIDEABLE_IDS)).toEqual([])
  })

  it('array with non-string entries — skips them', () => {
    expect(parseHiddenPref('[1, "sa", null, true]', UIR_HIDEABLE_IDS))
      .toEqual(['sa'])
  })

  it('empty array → []', () => {
    expect(parseHiddenPref('[]', UIR_HIDEABLE_IDS)).toEqual([])
  })
})

describe('serializeHiddenPref', () => {
  it('round-trips through parseHiddenPref', () => {
    const input = ['sa', 'detachment']
    const serialized = serializeHiddenPref(input)
    expect(parseHiddenPref(serialized, UIR_HIDEABLE_IDS)).toEqual(input)
  })

  it('produces valid JSON', () => {
    expect(() => JSON.parse(serializeHiddenPref(['sa']))).not.toThrow()
  })

  it('serializes empty array', () => {
    expect(serializeHiddenPref([])).toBe('[]')
  })
})

describe('visibleColSpan', () => {
  it('no hidden columns → 10 (4 mandatory + 6 hideable)', () => {
    expect(visibleColSpan(new Set())).toBe(10)
  })

  it('all hideable columns hidden → 4 (only mandatory remain)', () => {
    expect(visibleColSpan(new Set(UIR_HIDEABLE_IDS))).toBe(4)
  })

  it('two hideable columns hidden → 8', () => {
    expect(visibleColSpan(new Set(['sa', 'status']))).toBe(8)
  })

  it('one hideable column hidden → 9', () => {
    expect(visibleColSpan(new Set(['incident']))).toBe(9)
  })

  it('ignores non-hideable ids in the set (mandatory ids do not reduce count)', () => {
    // 'guard' and 'risk' are mandatory — adding them to the set must not reduce colSpan
    const setWithNonHideable = new Set(['guard', 'risk', 'sa', 'status'])
    // only 'sa' and 'status' are hideable → 4 + 4 = 8
    expect(visibleColSpan(setWithNonHideable)).toBe(8)
  })

  it('stray unknown id in set is also ignored', () => {
    const setWithBogus = new Set(['bogus', 'detachment'])
    // only 'detachment' is hideable → 4 + 5 = 9
    expect(visibleColSpan(setWithBogus)).toBe(9)
  })
})
