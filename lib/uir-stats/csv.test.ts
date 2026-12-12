import { describe, it, expect } from 'vitest'
import { csvCell, csvLine } from './csv'

describe('csvCell', () => {
  it('leaves plain values alone and quotes commas, quotes and newlines', () => {
    expect(csvCell('abc')).toBe('abc')
    expect(csvCell('a,b')).toBe('"a,b"')
    expect(csvCell('say "hi"')).toBe('"say ""hi"""')
    expect(csvCell('line1\nline2')).toBe('"line1\nline2"')
  })
  it('keeps numbers numeric, including negatives', () => {
    expect(csvCell(-49.9)).toBe('-49.9')
    expect(csvCell('-49.9')).toBe('-49.9')
    expect(csvCell(0)).toBe('0')
  })
  it('neutralises formula-looking text without touching numeric strings', () => {
    // escapeCsvCell (lib/csv.ts) only wraps a cell in quotes when it contains
    // a comma, quote, CR or LF — a bare apostrophe-prefixed cell has none of
    // those, so the neutralised output here is deliberately UNQUOTED.
    expect(csvCell('=SUM(A1)')).toBe("'=SUM(A1)")
    expect(csvCell('+1 (0917) 555')).toBe("'+1 (0917) 555")
    expect(csvCell('@here')).toBe("'@here")
  })
  it('neutralises a leading TAB, an OWASP vector escapeCsvCell also covers', () => {
    expect(csvCell('\tcmd')).toBe("'\tcmd")
  })
  it('renders null/undefined/booleans', () => {
    expect(csvCell(null)).toBe('')
    expect(csvCell(undefined)).toBe('')
    expect(csvCell(true)).toBe('true')
  })
})

describe('csvLine', () => {
  it('joins cells with commas and a CRLF', () => {
    expect(csvLine(['a', 1, null])).toBe('a,1,\r\n')
  })
})
