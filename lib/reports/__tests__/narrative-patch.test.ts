import { describe, it, expect } from 'vitest'
import { buildNarrativePatch, normalizeNarrativeValue, NARRATIVE_OUT_OF_DATE_MESSAGE } from '../narrative-patch'
import { UIR_NARRATIVE_FIELDS } from '../narrative-fields'

function fd(entries: Record<string, string>): FormData {
  const f = new FormData()
  for (const [k, v] of Object.entries(entries)) f.set(k, v)
  return f
}

describe('normalizeNarrativeValue', () => {
  it("matches the actions' `value || null` (no trimming)", () => {
    expect(normalizeNarrativeValue('')).toBeNull()
    expect(normalizeNarrativeValue(null)).toBeNull()
    expect(normalizeNarrativeValue(' a ')).toBe(' a ')
  })
})

describe('buildNarrativePatch', () => {
  it('writes only changed present fields and asks for the rev filter', () => {
    const r = buildNarrativePatch(fd({
      __narrative_rev: '3',
      who_text: 'Juan', __base_who_text: 'Juan',
      what_text: 'new what', __base_what_text: 'old what',
    }), UIR_NARRATIVE_FIELDS)
    expect(r).toEqual({ ok: true, changed: { what_text: 'new what' }, expectedRev: 3 })
  })
  it('omitted controls are never written (stacked editor has no HOW)', () => {
    const r = buildNarrativePatch(fd({ __narrative_rev: '0', who_text: 'a', __base_who_text: 'b' }), UIR_NARRATIVE_FIELDS)
    expect(r.ok && 'how_text' in r.changed).toBe(false)
  })
  it("null column rendered as '' compares equal", () => {
    const r = buildNarrativePatch(fd({ __narrative_rev: '1', why_text: '', __base_why_text: '' }), UIR_NARRATIVE_FIELDS)
    expect(r).toEqual({ ok: true, changed: {}, expectedRev: null })
  })
  it('clearing a field is a change to null', () => {
    const r = buildNarrativePatch(fd({ __narrative_rev: '1', why_text: '', __base_why_text: 'x' }), UIR_NARRATIVE_FIELDS)
    expect(r).toEqual({ ok: true, changed: { why_text: null }, expectedRev: 1 })
  })
  it('no narrative change ⇒ no rev filter (media / notes-only saves behave as today)', () => {
    const r = buildNarrativePatch(fd({ __narrative_rev: '7', what_text: 'same', __base_what_text: 'same' }), UIR_NARRATIVE_FIELDS)
    expect(r).toEqual({ ok: true, changed: {}, expectedRev: null })
  })
  it('a present control without its base is refused (form pre-dates the protocol)', () => {
    const r = buildNarrativePatch(fd({ __narrative_rev: '0', what_text: 'x' }), UIR_NARRATIVE_FIELDS)
    expect(r).toEqual({ ok: false, error: NARRATIVE_OUT_OF_DATE_MESSAGE })
  })
  it('a narrative change without a rev is refused', () => {
    const r = buildNarrativePatch(fd({ what_text: 'x', __base_what_text: 'y' }), UIR_NARRATIVE_FIELDS)
    expect(r).toEqual({ ok: false, error: NARRATIVE_OUT_OF_DATE_MESSAGE })
  })
  it('a malformed rev is refused', () => {
    const r = buildNarrativePatch(fd({ __narrative_rev: '-1', what_text: 'x', __base_what_text: 'y' }), UIR_NARRATIVE_FIELDS)
    expect(r.ok).toBe(false)
  })
})
