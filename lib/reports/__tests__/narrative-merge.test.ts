import { describe, it, expect } from 'vitest'
import { planAdopt, parseNarrativeDraft } from '../narrative-merge'
import type { NarrativeField } from '../narrative-fields'

const F: NarrativeField[] = ['what_text', 'how_text']

describe('planAdopt', () => {
  it('ignores an older or equal snapshot', () => {
    expect(planAdopt({ rev: 3, values: {} }, new Set(), { rev: 3, values: {} }, F)).toEqual({ advance: false, reconcile: [], conflicts: [] })
  })
  it('advances and reconciles every clean field that changed', () => {
    const r = planAdopt({ rev: 1, values: { what_text: 'A1', how_text: 'H1' } }, new Set(), { rev: 2, values: { what_text: 'B1', how_text: 'H1' } }, F)
    expect(r).toEqual({ advance: true, reconcile: ['what_text'], conflicts: [] })
  })
  it('a dirty field the server did NOT change keeps the user text and still advances', () => {
    const r = planAdopt({ rev: 1, values: { what_text: 'A1', how_text: 'H1' } }, new Set<NarrativeField>(['how_text']), { rev: 2, values: { what_text: 'B1', how_text: 'H1' } }, F)
    expect(r).toEqual({ advance: true, reconcile: ['what_text'], conflicts: [] })
  })
  it('a dirty field the server DID change is a conflict and nothing advances', () => {
    const r = planAdopt({ rev: 1, values: { what_text: 'A1' } }, new Set<NarrativeField>(['what_text']), { rev: 2, values: { what_text: 'B1' } }, F)
    expect(r).toEqual({ advance: false, reconcile: [], conflicts: ['what_text'] })
  })
})

describe('parseNarrativeDraft', () => {
  it('accepts { rev, texts } with string texts for known fields only', () => {
    expect(parseNarrativeDraft({ rev: 4, texts: { what_text: 'x', bogus: 'y' } }, F)).toEqual({ rev: 4, texts: { what_text: 'x' } })
  })
  it('rejects anything else (old format, wrong types)', () => {
    expect(parseNarrativeDraft({ what_text: 'x' }, F)).toBeNull()
    expect(parseNarrativeDraft({ rev: '4', texts: {} }, F)).toBeNull()
    expect(parseNarrativeDraft({ rev: 4, texts: { what_text: 5 } }, F)).toBeNull()
    expect(parseNarrativeDraft(null, F)).toBeNull()
  })
})
