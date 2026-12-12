import { describe, it, expect } from 'vitest'
import { crlfNewlines, lfNewlines, matchNewlines, sameIgnoringNewlineStyle } from '../newlines'

describe('newlines', () => {
  it('crlfNewlines / lfNewlines convert every line-break form, lone CR included', () => {
    expect(crlfNewlines('x\ny\rz\r\n')).toBe('x\r\ny\r\nz\r\n')
    expect(lfNewlines('x\r\ny\rz\n')).toBe('x\ny\nz\n')
  })
  it('matchNewlines: CRLF when the original carries a CR, unchanged otherwise', () => {
    expect(matchNewlines('a\nb', 'a\r\nb')).toBe('a\r\nb')
    expect(matchNewlines('a\r\nb', 'a\r\nb')).toBe('a\r\nb')          // already CRLF: not doubled
    expect(matchNewlines('a\nb', 'a\nb')).toBe('a\nb')
    expect(matchNewlines('a\nb', 'single line')).toBe('a\nb')         // a break the model added keeps LF
  })
  // MUTATION: compare the raw strings (a === b) -> the CRLF/LF/CR cases go red.
  it('sameIgnoringNewlineStyle: equal when only the line-break form differs (CRLF, LF, lone CR)', () => {
    expect(sameIgnoringNewlineStyle('a\r\nb', 'a\nb')).toBe(true)
    expect(sameIgnoringNewlineStyle('a\rb', 'a\r\nb')).toBe(true)
    expect(sameIgnoringNewlineStyle('', '')).toBe(true)
  })
  // MUTATION: strip all whitespace before comparing -> the missing-break and a-space cases go red.
  it('sameIgnoringNewlineStyle: any other difference — a missing, extra or moved break, or other text — is a real edit', () => {
    expect(sameIgnoringNewlineStyle('a\nb', 'ab')).toBe(false)
    expect(sameIgnoringNewlineStyle('a\nb\n', 'a\nb')).toBe(false)
    expect(sameIgnoringNewlineStyle('a\n\nb', 'a\nb')).toBe(false)
    expect(sameIgnoringNewlineStyle('a b', 'a\nb')).toBe(false)
  })
})
