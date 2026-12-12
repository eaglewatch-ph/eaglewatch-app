import { describe, it, expect } from 'vitest'
import { escapeCsvCell, toCsv } from '@/lib/csv'

// The `neutralizeFormulaInjection` predicate itself is unit-tested in
// lib/__tests__/formula-injection.test.ts (its shared home). These tests cover
// how the CSV serializer composes that neutralization with RFC-4180 quoting.

describe('escapeCsvCell', () => {
  it('renders null/undefined as empty string', () => {
    expect(escapeCsvCell(null)).toBe('')
    expect(escapeCsvCell(undefined)).toBe('')
  })
  it('stringifies numbers and booleans', () => {
    expect(escapeCsvCell(42)).toBe('42')
    expect(escapeCsvCell(true)).toBe('true')
  })
  it('neutralizes BEFORE quoting (order is load-bearing)', () => {
    expect(escapeCsvCell('=1+1,2')).toBe('"\'=1+1,2"')
    expect(escapeCsvCell('@SUM(A1,B1)')).toBe('"\'@SUM(A1,B1)"')
  })
  it('neutralizes without quoting when no CSV special char is present', () => {
    expect(escapeCsvCell('=1+1')).toBe("'=1+1")
    expect(escapeCsvCell('-5')).toBe("'-5")
  })
  it('still applies RFC-4180 quoting for commas, quotes, newlines, CR', () => {
    expect(escapeCsvCell('a,b')).toBe('"a,b"')
    expect(escapeCsvCell('say "hi"')).toBe('"say ""hi"""')
    expect(escapeCsvCell('l1\nl2')).toBe('"l1\nl2"')
    expect(escapeCsvCell('l1\r\nl2')).toBe('"l1\r\nl2"')
  })
  it('a CR-prefixed cell is neutralized AND RFC-4180 quoted (CR present at index 1)', () => {
    expect(escapeCsvCell('\rdanger')).toBe('"\'\rdanger"')
  })
})

describe('toCsv', () => {
  it('neutralizes formula-injection in data cells, leaves safe headers alone', () => {
    const csv = toCsv(
      [{ header: 'Name', accessor: (r: { name: string }) => r.name }],
      [{ name: '=cmd|calc' }, { name: 'Ron Tito' }],
    )
    expect(csv).toBe("Name\r\n'=cmd|calc\r\nRon Tito")
  })
  it('neutralizes a formula-injection header too', () => {
    const csv = toCsv(
      [{ header: '=danger', accessor: (r: { v: string }) => r.v }],
      [{ v: 'x' }],
    )
    expect(csv).toBe("'=danger\r\nx")
  })
})
