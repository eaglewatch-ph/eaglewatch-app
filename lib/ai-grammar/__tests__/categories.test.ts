import { describe, it, expect } from 'vitest'
import { CATEGORIES, CATEGORY_LABELS } from '../categories'

describe('CATEGORY_LABELS', () => {
  it('labels every category in plain words', () => {
    expect(Object.keys(CATEGORY_LABELS).sort()).toEqual([...CATEGORIES].sort())
    expect(CATEGORY_LABELS.taglish_translation).toBe('Taglish → English')
    expect(CATEGORY_LABELS.punctuation_capitalisation).toBe('Punctuation & capitalisation')
  })
})
