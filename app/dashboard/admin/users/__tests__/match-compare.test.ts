import { describe, it, expect } from 'vitest'
import { compareNames } from '../match-compare'

describe('compareNames', () => {
  // Letters outside a-z were dropped, so two different surnames both reduced to "ana" and got a "matches" tick on an identity check.
  it('does not tie names that differ only in non-Latin letters, but still folds accents', () => {
    expect(compareNames('Ana 王', 'Ana 李')).toBe('differs')
    expect(compareNames('Peña, Ana', 'ana pena')).toBe('same')
  })

  // Combining marks outside U+0300-036F (e.g. Devanagari vowel signs) were treated as separators, so different names collapsed to the same tokens.
  it('does not tie names that differ only in a combining mark outside the accent range', () => {
    expect(compareNames('Ana कि', 'Ana कु')).toBe('differs')
  })
})
