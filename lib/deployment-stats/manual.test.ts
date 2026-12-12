// Manual-entry registry + parseManualEntries (PR3). The registry is the
// single source both the form and the server action validate against, so
// these tests pin (a) its consistency with the coverage registry and (b) the
// parse semantics: blank = delete, auto totals, free-dim rules, day bounds.
import { describe, expect, it } from 'vitest'
import {
  MANUAL_SECTIONS,
  manualAllowlist,
  parseManualEntries,
  type ManualEntryInput,
} from './manual'
import { METRIC_COVERAGE } from './coverage'

const DAY = '2026-08-17'

function parse(entries: ManualEntryInput[], day = DAY, maxDay = '2026-08-18') {
  return parseManualEntries(day, entries, maxDay)
}

describe('manual registry consistency', () => {
  const metrics = MANUAL_SECTIONS.flatMap((s) => s.metrics)

  it('has no duplicate metric keys across sections', () => {
    const keys = metrics.map((m) => m.key)
    expect(new Set(keys).size).toBe(keys.length)
  })

  it('every manual metric exists in the coverage registry', () => {
    for (const m of metrics) {
      expect(METRIC_COVERAGE[m.key as keyof typeof METRIC_COVERAGE], m.key).toBeTruthy()
    }
  })

  it('every fixed dim is labelled in the coverage registry', () => {
    for (const m of metrics) {
      if (m.kind !== 'fixed') continue
      const cov = METRIC_COVERAGE[m.key as keyof typeof METRIC_COVERAGE]
      for (const d of m.dims ?? []) {
        expect(cov.dimLabels[d.dim], `${m.key}/${d.dim}`).toBeTruthy()
      }
    }
  })

  it('fixed metrics declare at least one dim; scalar/free declare none', () => {
    for (const m of metrics) {
      if (m.kind === 'fixed') expect((m.dims ?? []).length).toBeGreaterThan(0)
      else expect(m.dims).toBeUndefined()
    }
  })

  it('the allowlist mirrors the registry kinds', () => {
    const allow = manualAllowlist()
    expect(allow.get('barracks_occupancy')).toBeNull()
    expect(allow.get('hr_applied')).toEqual(new Set(['']))
    expect(allow.get('accessibility_category')).toEqual(new Set(['a', 'b', 'c', 'd', 'e', 'f']))
    expect(allow.get('awol_notice')).toEqual(new Set(['2nd', '3rd']))
    expect(allow.get('warning')).toEqual(new Set(['double', 'triple']))
    // App-owned metrics must NOT be enterable.
    expect(allow.has('resigned')).toBe(false)
    expect(allow.has('suspension')).toBe(false)
  })
})

describe('parseManualEntries — day bounds', () => {
  it('rejects a malformed day', () => {
    expect(parse([], '18-08-2026')).toEqual({ ok: false, error: 'Invalid date.' })
  })

  it('rejects a day before the statistics era', () => {
    const res = parse([], '2025-12-31')
    expect(res.ok).toBe(false)
  })

  it('rejects a day after maxDay but accepts maxDay itself', () => {
    expect(parse([], '2026-08-19', '2026-08-18').ok).toBe(false)
    expect(parse([], '2026-08-18', '2026-08-18').ok).toBe(true)
  })
})

describe('parseManualEntries — values', () => {
  it('splits numeric values into upserts and blanks into deletes', () => {
    const res = parse([
      { metricKey: 'hr_applied', dim: '', value: '12' },
      { metricKey: 'hr_passed', dim: '', value: '' },
    ])
    if (!res.ok) throw new Error(res.error)
    expect(res.upserts).toEqual([{ metric_key: 'hr_applied', dim: '', value: 12 }])
    expect(res.deletes).toEqual([{ metric_key: 'hr_passed', dim: '' }])
  })

  it('rejects unknown metrics, unknown dims, and a dim on a scalar metric', () => {
    expect(parse([{ metricKey: 'resigned', dim: 'total', value: '1' }]).ok).toBe(false)
    expect(parse([{ metricKey: 'awol_notice', dim: '1st', value: '1' }]).ok).toBe(false)
    expect(parse([{ metricKey: 'hr_applied', dim: 'x', value: '1' }]).ok).toBe(false)
  })

  it('rejects duplicates, negatives, and non-numeric values', () => {
    expect(
      parse([
        { metricKey: 'hr_applied', dim: '', value: '1' },
        { metricKey: 'hr_applied', dim: '', value: '2' },
      ]).ok,
    ).toBe(false)
    expect(parse([{ metricKey: 'hr_applied', dim: '', value: '-1' }]).ok).toBe(false)
    expect(parse([{ metricKey: 'hr_applied', dim: '', value: 'abc' }]).ok).toBe(false)
  })
})

describe('parseManualEntries — auto totals (accessibility A–F)', () => {
  it('writes total = sum of the entered dims', () => {
    const res = parse([
      { metricKey: 'accessibility_category', dim: 'a', value: '2' },
      { metricKey: 'accessibility_category', dim: 'b', value: '3' },
    ])
    if (!res.ok) throw new Error(res.error)
    expect(res.upserts).toContainEqual({ metric_key: 'accessibility_category', dim: 'total', value: 5 })
  })

  it('a cleared dim contributes 0 and still gets its delete', () => {
    const res = parse([
      { metricKey: 'accessibility_category', dim: 'a', value: '4' },
      { metricKey: 'accessibility_category', dim: 'b', value: '' },
    ])
    if (!res.ok) throw new Error(res.error)
    expect(res.upserts).toContainEqual({ metric_key: 'accessibility_category', dim: 'total', value: 4 })
    expect(res.deletes).toContainEqual({ metric_key: 'accessibility_category', dim: 'b' })
  })

  it('deletes the total when every touched dim is cleared', () => {
    const res = parse([
      { metricKey: 'accessibility_category', dim: 'a', value: '' },
      { metricKey: 'accessibility_category', dim: 'b', value: '' },
    ])
    if (!res.ok) throw new Error(res.error)
    expect(res.upserts).toEqual([])
    expect(res.deletes).toContainEqual({ metric_key: 'accessibility_category', dim: 'total' })
  })

  it('metrics without autoTotal never get a synthetic total', () => {
    const res = parse([{ metricKey: 'awol_notice', dim: '2nd', value: '1' }])
    if (!res.ok) throw new Error(res.error)
    expect(res.upserts.some((u) => u.dim === 'total')).toBe(false)
  })
})

describe('parseManualEntries — free dims (barracks)', () => {
  it('stores the raw room label as the dim', () => {
    const res = parse([{ metricKey: 'barracks_occupancy', dim: 'Room 2A', value: '8' }])
    if (!res.ok) throw new Error(res.error)
    expect(res.upserts).toEqual([{ metric_key: 'barracks_occupancy', dim: 'Room 2A', value: 8 }])
  })

  it('a blank value deletes the room row', () => {
    const res = parse([{ metricKey: 'barracks_occupancy', dim: 'Room 2A', value: '' }])
    if (!res.ok) throw new Error(res.error)
    expect(res.deletes).toEqual([{ metric_key: 'barracks_occupancy', dim: 'Room 2A' }])
  })

  it('rejects an empty room name, a reserved "total", and an over-long name', () => {
    expect(parse([{ metricKey: 'barracks_occupancy', dim: '', value: '3' }]).ok).toBe(false)
    expect(parse([{ metricKey: 'barracks_occupancy', dim: 'Total', value: '3' }]).ok).toBe(false)
    expect(parse([{ metricKey: 'barracks_occupancy', dim: 'x'.repeat(81), value: '3' }]).ok).toBe(false)
  })
})
