import { describe, it, expect } from 'vitest'
import {
  CI_NARRATIVE_FIELDS, UIR_NARRATIVE_FIELDS, narrativeFieldsFor, isNarrativeFieldFor, NARRATIVE_FIELD_LABELS, pickNarrativeValues,
} from '../narrative-fields'

describe('narrative fields', () => {
  it('CI checks all nine narrative columns', () => {
    expect(CI_NARRATIVE_FIELDS).toEqual([
      'who_text', 'what_text', 'when_text', 'where_text', 'why_text', 'how_text',
      'investigation_result', 'actions_taken', 'recommendation',
    ])
  })
  it('UIR excludes when_text (a datetime value) and CI-only columns', () => {
    expect(UIR_NARRATIVE_FIELDS).toEqual(['who_text', 'what_text', 'where_text', 'why_text', 'how_text', 'actions_taken'])
    expect(isNarrativeFieldFor('uir', 'when_text')).toBe(false)
    expect(isNarrativeFieldFor('uir', 'recommendation')).toBe(false)
    expect(isNarrativeFieldFor('ci', 'when_text')).toBe(true)
  })
  it('narrativeFieldsFor picks by kind', () => {
    expect(narrativeFieldsFor('ci')).toBe(CI_NARRATIVE_FIELDS)
    expect(narrativeFieldsFor('uir')).toBe(UIR_NARRATIVE_FIELDS)
  })
  it('every field has a label', () => {
    for (const f of CI_NARRATIVE_FIELDS) expect(NARRATIVE_FIELD_LABELS[f]).toBeTruthy()
  })
  it('pickNarrativeValues maps missing / undefined to null', () => {
    expect(pickNarrativeValues({ what_text: 'x', other: 1 }, ['what_text', 'how_text'])).toEqual({ what_text: 'x', how_text: null })
  })
})
