import { describe, it, expect } from 'vitest'
import { mergeRecovery, parseRecoveryV2, type RecoveryV2 } from '../narrative-recovery'
import type { NarrativeField } from '@/lib/reports/narrative-fields'

const F: NarrativeField[] = ['what_text', 'how_text']
const EMPTY: RecoveryV2 = { v: 2, entries: {} }

describe('parseRecoveryV2', () => {
  it('upgrades a v1 { texts } record to v2 without loss, one recovered entry per field', () => {
    const t = 1_700_000_000_000
    expect(parseRecoveryV2({ texts: { what_text: 'legacy what', how_text: 3, junk: 'y' } }, F, t)).toEqual({
      v: 2,
      entries: { what_text: [{ text: 'legacy what', source: 'recovered', savedAt: t }] },
    })
  })
  it('reads an existing v2 record back unchanged', () => {
    const rec: RecoveryV2 = { v: 2, entries: { what_text: [{ text: 'a', source: 'earlier_draft', savedAt: 1 }, { text: 'b', source: 'later_draft', savedAt: 2 }] } }
    expect(parseRecoveryV2(rec, F, 999)).toEqual(rec)
  })
  it('anything unrecognised is empty, not null - callers always have a base to merge onto', () => {
    expect(parseRecoveryV2('nope', F, 1)).toEqual(EMPTY)
    expect(parseRecoveryV2(null, F, 1)).toEqual(EMPTY)
    expect(parseRecoveryV2({ v: 2, entries: 'nope' }, F, 1)).toEqual(EMPTY)
  })
  it("drops entries for fields not in the caller's field list", () => {
    expect(parseRecoveryV2({ texts: { what_text: 'x', reviewer_notes: 'y' } }, F, 1)).toEqual({
      v: 2, entries: { what_text: [{ text: 'x', source: 'recovered', savedAt: 1 }] },
    })
  })
  it('drops a per-field value in a v2 record that is not an array', () => {
    expect(parseRecoveryV2({ v: 2, entries: { what_text: 'not-an-array' } }, F, 1)).toEqual(EMPTY)
  })
  it('skips v2 list items that are not objects', () => {
    expect(parseRecoveryV2({ v: 2, entries: { what_text: ['not-an-object', 42, null, true] } }, F, 1)).toEqual(EMPTY)
  })
  it("falls back to source 'recovered' when an entry's source is missing or invalid", () => {
    expect(parseRecoveryV2({
      v: 2,
      entries: { what_text: [{ text: 'no source', savedAt: 5 }, { text: 'bad source', source: 'bogus', savedAt: 6 }] },
    }, F, 1)).toEqual({
      v: 2,
      entries: {
        what_text: [
          { text: 'no source', source: 'recovered', savedAt: 5 },
          { text: 'bad source', source: 'recovered', savedAt: 6 },
        ],
      },
    })
  })
  it("falls back to the record's savedAt when an entry's savedAt is missing or invalid", () => {
    expect(parseRecoveryV2({
      v: 2,
      entries: { what_text: [{ text: 'no savedAt', source: 'earlier_draft' }, { text: 'bad savedAt', source: 'later_draft', savedAt: 'nope' }] },
    }, F, 42)).toEqual({
      v: 2,
      entries: {
        what_text: [
          { text: 'no savedAt', source: 'earlier_draft', savedAt: 42 },
          { text: 'bad savedAt', source: 'later_draft', savedAt: 42 },
        ],
      },
    })
  })
  it('drops v2 entries whose text is blank - not worth recovering', () => {
    expect(parseRecoveryV2({
      v: 2,
      entries: { what_text: [{ text: '   ', source: 'earlier_draft', savedAt: 1 }, { text: 'kept', source: 'later_draft', savedAt: 2 }] },
    }, F, 1)).toEqual({
      v: 2, entries: { what_text: [{ text: 'kept', source: 'later_draft', savedAt: 2 }] },
    })
  })
  it('drops a v1 texts entry that is blank - not worth recovering', () => {
    expect(parseRecoveryV2({ texts: { what_text: '   ', how_text: 'kept' } }, F, 1)).toEqual({
      v: 2, entries: { how_text: [{ text: 'kept', source: 'recovered', savedAt: 1 }] },
    })
  })
})

describe('mergeRecovery', () => {
  it('legacy and stale texts that differ are both kept, legacy first', () => {
    const { next, changed } = mergeRecovery(EMPTY, [
      { field: 'what_text', text: 'legacy what', source: 'earlier_draft', savedAt: 1 },
      { field: 'what_text', text: 'stale what', source: 'later_draft', savedAt: 2 },
    ])
    expect(changed).toBe(true)
    expect(next.entries.what_text).toEqual([
      { text: 'legacy what', source: 'earlier_draft', savedAt: 1 },
      { text: 'stale what', source: 'later_draft', savedAt: 2 },
    ])
  })
  it('legacy and stale texts that are IDENTICAL collapse to one entry', () => {
    const { next, changed } = mergeRecovery(EMPTY, [
      { field: 'what_text', text: 'same text', source: 'earlier_draft', savedAt: 1 },
      { field: 'what_text', text: 'same text', source: 'later_draft', savedAt: 2 },
    ])
    expect(changed).toBe(true)
    expect(next.entries.what_text).toEqual([{ text: 'same text', source: 'earlier_draft', savedAt: 1 }])
  })
  it('a second reload with the same text adds nothing and reports unchanged', () => {
    const first = mergeRecovery(EMPTY, [{ field: 'what_text', text: 'a', source: 'earlier_draft', savedAt: 1 }])
    const second = mergeRecovery(first.next, [{ field: 'what_text', text: 'a', source: 'earlier_draft', savedAt: 5 }])
    expect(second.changed).toBe(false)
    expect(second.next).toEqual(first.next)
  })
  it('a third distinct text is appended after the first two', () => {
    const step1 = mergeRecovery(EMPTY, [{ field: 'what_text', text: 'a', source: 'earlier_draft', savedAt: 1 }])
    const step2 = mergeRecovery(step1.next, [{ field: 'what_text', text: 'b', source: 'later_draft', savedAt: 2 }])
    const step3 = mergeRecovery(step2.next, [{ field: 'what_text', text: 'c', source: 'recovered', savedAt: 3 }])
    expect(step3.next.entries.what_text?.map((e) => e.text)).toEqual(['a', 'b', 'c'])
  })
  it('does not touch other fields', () => {
    const base: RecoveryV2 = { v: 2, entries: { how_text: [{ text: 'kept', source: 'recovered', savedAt: 1 }] } }
    const { next } = mergeRecovery(base, [{ field: 'what_text', text: 'new', source: 'earlier_draft', savedAt: 2 }])
    expect(next.entries.how_text).toEqual([{ text: 'kept', source: 'recovered', savedAt: 1 }])
    expect(next.entries.what_text).toEqual([{ text: 'new', source: 'earlier_draft', savedAt: 2 }])
  })
  it('skips additions whose text is blank (empty or whitespace-only) - not worth recovering', () => {
    const { next, changed } = mergeRecovery(EMPTY, [
      { field: 'what_text', text: '   ', source: 'earlier_draft', savedAt: 1 },
      { field: 'what_text', text: 'kept', source: 'later_draft', savedAt: 2 },
    ])
    expect(changed).toBe(true)
    expect(next.entries.what_text).toEqual([{ text: 'kept', source: 'later_draft', savedAt: 2 }])
  })
  it('reports unchanged when every addition is blank', () => {
    const { next, changed } = mergeRecovery(EMPTY, [{ field: 'what_text', text: '', source: 'earlier_draft', savedAt: 1 }])
    expect(changed).toBe(false)
    expect(next).toEqual(EMPTY)
  })
})
