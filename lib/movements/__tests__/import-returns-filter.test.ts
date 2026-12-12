import { describe, expect, it } from 'vitest'
import { phtDayBoundsUtc } from '@/lib/datetime/pht'
import { SYSTEM_ACTOR_ID } from '@/lib/system-actor'
import type { GuardSearch } from '@/lib/movements/guard-search'
import {
  GM_SOURCE_IMPORT_RETURNS, importReturnsChipLabel, importReturnsHref, parseImportReturns, withoutImportReturnsHref,
} from '@/lib/movements/import-returns-filter'
import { applyGmStatusFilter, deserializeGmFilter, describeGmFilter, parseGmFilter, serializeGmFilter } from '@/lib/movements/queue-filter'

const FROM = '2026-10-28T03:00:00.123456+00:00'
const TO = '2026-10-28T03:09:41+00:00'
const GOOD = { source: GM_SOURCE_IMPORT_RETURNS, created_from: FROM, created_to: TO }
const NO_SEARCH: GuardSearch = { tokens: [], codeIds: [] }

function recorder() {
  const calls: Array<[string, ...unknown[]]> = []
  const b: Record<string, (...a: unknown[]) => unknown> = {}
  for (const m of ['eq', 'gte', 'lte', 'is', 'in', 'or', 'ilike', 'like', 'not']) b[m] = (...a) => { calls.push([m, ...a]); return b }
  return { b, calls }
}

describe('parseImportReturns', () => {
  it('accepts a valid pair', () => expect(parseImportReturns(GOOD)).toEqual({ from: FROM, to: TO }))
  it('accepts a real run_day and carries it; with none the result has no runDay key', () => {
    expect(parseImportReturns({ ...GOOD, run_day: '2026-10-28' })).toEqual({ from: FROM, to: TO, runDay: '2026-10-28' })
    expect(parseImportReturns(GOOD)).not.toHaveProperty('runDay')
  })
  it.each([
    ['wrong source', { ...GOOD, source: 'other' }],
    ['missing source', { created_from: FROM, created_to: TO }],
    ['bad ISO', { ...GOOD, created_from: 'yesterday' }],
    ['a date-only value', { ...GOOD, created_to: '2026-10-28' }],
    ['a local time with no offset', { ...GOOD, created_from: '2026-10-28T03:00:00' }],
    ['an impossible instant', { ...GOOD, created_to: '2026-13-40T00:00:00Z' }],
    ['from after to', { ...GOOD, created_from: TO, created_to: FROM }],
    ['an array value', { ...GOOD, created_from: [FROM] }],
    ['a run_day that is not a date', { ...GOOD, run_day: 'yesterday' }],
    ['an impossible run_day', { ...GOOD, run_day: '2026-02-30' }],
    ['an unpadded run_day', { ...GOOD, run_day: '2026-10-8' }],
    ['a run_day with a time', { ...GOOD, run_day: '2026-10-28T00:00:00Z' }],
    ['an empty run_day', { ...GOOD, run_day: '' }],
    ['an array run_day', { ...GOOD, run_day: ['2026-10-28'] }],
  ])('ignores the filter for %s', (_n, sp) => expect(parseImportReturns(sp as never)).toBeUndefined())
})

describe('queue filter with the import-returns narrowing', () => {
  it('parse: no date section defaults to today while the narrowing is on (the run is old); explicit params still win', () => {
    const f = parseGmFilter({ ...GOOD }, '2026-11-05')
    expect(f.importReturns).toEqual({ from: FROM, to: TO })
    expect(f.dates.acknowledged).toEqual({ from: '', to: '' })
    expect(f.dates.deployed).toEqual({ from: '', to: '' })
    expect(parseGmFilter({ ...GOOD, from: '2026-10-28' }, '2026-11-05').dates.acknowledged.from).toBe('2026-10-28')
  })
  it('parse: a bad pair is ignored and the ordinary defaults return', () => {
    const f = parseGmFilter({ ...GOOD, created_to: 'nope' }, '2026-11-05')
    expect(f.importReturns).toBeUndefined()
    expect(f.dates.acknowledged.from).toBe('2026-11-05')
  })
  it('serialize / deserialize round-trips, and stays out of the way when the narrowing is off', () => {
    const f = parseGmFilter({ ...GOOD }, '2026-11-05')
    const ser = serializeGmFilter(f)
    expect(ser).toMatchObject({ source: GM_SOURCE_IMPORT_RETURNS, created_from: FROM, created_to: TO })
    expect(deserializeGmFilter(ser).importReturns).toEqual({ from: FROM, to: TO })
    const plain = serializeGmFilter(parseGmFilter({}, '2026-11-05'))
    expect(Object.keys(plain)).not.toContain('source')
    expect(deserializeGmFilter(plain).importReturns).toBeUndefined()
  })
  it('run_day: parsed into the filter, serialized, and restored; the query still selects by the span only', () => {
    const f = parseGmFilter({ ...GOOD, run_day: '2026-10-28' }, '2026-11-05')
    expect(f.importReturns).toEqual({ from: FROM, to: TO, runDay: '2026-10-28' })
    const ser = serializeGmFilter(f)
    expect(ser).toMatchObject({ source: GM_SOURCE_IMPORT_RETURNS, created_from: FROM, created_to: TO, run_day: '2026-10-28' })
    expect(deserializeGmFilter(ser).importReturns).toEqual({ from: FROM, to: TO, runDay: '2026-10-28' })
    expect(Object.keys(serializeGmFilter(parseGmFilter({ ...GOOD }, '2026-11-05')))).not.toContain('run_day')
    const { b, calls } = recorder()
    applyGmStatusFilter(b, 'acknowledged', f, NO_SEARCH)
    expect(calls.filter((c) => c[0] === 'gte' && c[1] === 'created_at')).toEqual([['gte', 'created_at', FROM]])
    expect(calls.filter((c) => c[0] === 'lte' && c[1] === 'created_at')).toEqual([['lte', 'created_at', TO]])
    expect(calls.some((c) => c.includes('2026-10-28'))).toBe(false)
  })
  it('deserialize refuses a run_day on its own, or a bad one, like any half-set narrowing', () => {
    const ser = serializeGmFilter(parseGmFilter({ ...GOOD, run_day: '2026-10-28' }, '2026-11-05'))
    const plain = serializeGmFilter(parseGmFilter({}, '2026-11-05'))
    expect(() => deserializeGmFilter({ ...plain, run_day: '2026-10-28' })).toThrow('Invalid filter')
    expect(() => deserializeGmFilter({ ...ser, run_day: 'nope' })).toThrow('Invalid filter')
    expect(() => deserializeGmFilter({ ...ser, run_day: '2026-02-30' })).toThrow('Invalid filter')
    expect(() => deserializeGmFilter({ ...ser, run_day: null })).toThrow('Invalid filter')
    const { run_day: _drop, ...noRunDay } = ser
    expect(deserializeGmFilter(noRunDay).importReturns).toEqual({ from: FROM, to: TO })
  })
  it('deserialize refuses (never widens) a half-set or malformed narrowing', () => {
    const ser = serializeGmFilter(parseGmFilter({ ...GOOD }, '2026-11-05'))
    expect(() => deserializeGmFilter({ ...ser, created_to: 'nope' })).toThrow('Invalid filter')
    expect(() => deserializeGmFilter({ ...ser, source: 'x' })).toThrow('Invalid filter')
    const { created_from: _drop, ...half } = ser
    expect(() => deserializeGmFilter(half)).toThrow('Invalid filter')
  })
  it('applies: system actor, import notes prefix, AO/borrowed types and the created_at span', () => {
    const { b, calls } = recorder()
    applyGmStatusFilter(b, 'acknowledged', parseGmFilter({ ...GOOD }, '2026-11-05'), NO_SEARCH)
    expect(calls).toContainEqual(['eq', 'submitted_by', SYSTEM_ACTOR_ID])
    expect(calls).toContainEqual(['like', 'notes', 'Auto-filed by roster reseed%'])
    expect(calls).toContainEqual(['in', 'movement_type', ['assignment_order', 'on_duty_borrowed']])
    expect(calls).toContainEqual(['gte', 'created_at', FROM])
    expect(calls).toContainEqual(['lte', 'created_at', TO])
    expect(calls.filter((c) => c[0] === 'gte' && c[1] === 'reviewed_at')).toHaveLength(0)
  })
  it('without the narrowing, no submitter / notes / created_at call is added', () => {
    const { b, calls } = recorder()
    applyGmStatusFilter(b, 'pending', parseGmFilter({}, '2026-11-05'), NO_SEARCH)
    expect(calls.some((c) => c[1] === 'submitted_by' || c[1] === 'notes' || c[1] === 'created_at')).toBe(false)
  })
  it('describes the narrowing for the select-all dialog', () => {
    expect(describeGmFilter(parseGmFilter({ ...GOOD }, '2026-11-05'), {})).toContain('Returns filed by the 28 Oct import')
  })
  it('keeps the PHT bounds helper untouched', () => expect(phtDayBoundsUtc('2026-10-28').gteUtc).toBeTruthy())
})

describe('link, chip and remove href', () => {
  it('the link carries the three params and round-trips through parse', () => {
    const href = importReturnsHref({ from: FROM, to: '2026-10-28T11:30:00+08:00' })
    const q = new URL(href, 'https://x.test').searchParams
    expect(href.startsWith('/dashboard/admin/deployment/guard-movement?source=roster-import-returns&')).toBe(true)
    expect(parseImportReturns(Object.fromEntries(q))).toEqual({ from: FROM, to: '2026-10-28T11:30:00+08:00' })
  })
  it('the chip names the PHT day of the run start', () => {
    expect(importReturnsChipLabel({ from: '2026-10-27T17:00:00Z', to: TO })).toBe('Returns filed by the 28 Oct import')
  })
  it('the chip names the run day, not the span start, when the span reaches back into an adopted earlier run', () => {
    // The 28 Oct run adopted the unfinished 21 Oct run: its span starts on 21 Oct, but the popover says "the 28 Oct import".
    const span = { from: '2026-10-21T03:00:00+00:00', to: TO }
    expect(importReturnsChipLabel({ ...span, runDay: '2026-10-28' })).toBe('Returns filed by the 28 Oct import')
    expect(importReturnsChipLabel(span)).toBe('Returns filed by the roster imports of 21 Oct – 28 Oct')
  })
  it('without a run day: one PHT day keeps the single-import label, several days name the range, an unreadable instant falls back', () => {
    expect(importReturnsChipLabel({ from: FROM, to: TO })).toBe('Returns filed by the 28 Oct import')
    // 17:00Z on the 27th is 01:00 PHT on the 28th: still one PHT day.
    expect(importReturnsChipLabel({ from: '2026-10-27T17:00:00Z', to: '2026-10-28T15:00:00Z' })).toBe('Returns filed by the 28 Oct import')
    expect(importReturnsChipLabel({ from: '2026-10-07T03:00:00Z', to: '2026-10-28T03:09:00Z' })).toBe('Returns filed by the roster imports of 7 Oct – 28 Oct')
    expect(importReturnsChipLabel({ from: 'nope', to: TO })).toBe('Returns filed by the roster import')
  })
  it('a run day that cannot be formatted shows the raw key', () => {
    expect(importReturnsChipLabel({ from: FROM, to: TO, runDay: '2026-13-40' })).toBe('Returns filed by the 2026-13-40 import')
  })
  it('the link carries run_day when set and round-trips it; without one there is no run_day param', () => {
    const href = importReturnsHref({ from: FROM, to: TO, runDay: '2026-10-28' })
    expect(href.endsWith('&run_day=2026-10-28')).toBe(true)
    expect(parseImportReturns(Object.fromEntries(new URL(href, 'https://x.test').searchParams))).toEqual({ from: FROM, to: TO, runDay: '2026-10-28' })
    expect(importReturnsHref({ from: FROM, to: TO })).not.toContain('run_day')
  })
  it('remove keeps the other params; with none left it asks for the unsaved default', () => {
    expect(withoutImportReturnsHref({ ...GOOD, type: 'assignment_order', det: 'abc' })).toBe(
      '/dashboard/admin/deployment/guard-movement?type=assignment_order&det=abc')
    expect(withoutImportReturnsHref({ ...GOOD })).toBe('/dashboard/admin/deployment/guard-movement?view=none')
  })
  it('remove drops run_day with the rest of the filter', () => {
    expect(withoutImportReturnsHref({ ...GOOD, run_day: '2026-10-28', type: 'assignment_order' })).toBe(
      '/dashboard/admin/deployment/guard-movement?type=assignment_order')
    expect(withoutImportReturnsHref({ ...GOOD, run_day: '2026-10-28' })).toBe('/dashboard/admin/deployment/guard-movement?view=none')
  })
})
