// lib/dashboard/__tests__/csv-export.test.ts
import { describe, it, expect } from 'vitest'
import { toCsvString, escapeCsv } from '@/lib/dashboard/csv-export'

describe('escapeCsv', () => {
  it('returns plain strings unquoted', () => {
    expect(escapeCsv('hello')).toBe('hello')
  })
  it('quotes strings containing commas', () => {
    expect(escapeCsv('a,b')).toBe('"a,b"')
  })
  it('quotes strings containing double-quotes and doubles them', () => {
    expect(escapeCsv('say "hi"')).toBe('"say ""hi"""')
  })
  it('quotes strings containing newlines', () => {
    expect(escapeCsv('line1\nline2')).toBe('"line1\nline2"')
  })
  it('renders null and undefined as empty string', () => {
    expect(escapeCsv(null)).toBe('')
    expect(escapeCsv(undefined)).toBe('')
  })
  it('preserves numbers as-is', () => {
    expect(escapeCsv(42)).toBe('42')
    expect(escapeCsv(3.14)).toBe('3.14')
  })
  it('stringifies booleans', () => {
    expect(escapeCsv(true)).toBe('true')
    expect(escapeCsv(false)).toBe('false')
  })
  it('neutralizes formula-injection vectors by prefixing a quote', () => {
    expect(escapeCsv('=1+1')).toBe("'=1+1")
    expect(escapeCsv('+639171234567')).toBe("'+639171234567")
    expect(escapeCsv('@cmd')).toBe("'@cmd")
    expect(escapeCsv('=1+1,2')).toBe('"\'=1+1,2"')
  })
})

type Row = { name: string; count: number; note: string | null }

describe('toCsvString', () => {
  it('builds a CSV with header + rows', () => {
    const rows: Row[] = [
      { name: 'alpha', count: 1, note: 'first' },
      { name: 'beta',  count: 2, note: null },
    ]
    const csv = toCsvString(rows, [
      { label: 'Name',  field: 'name' },
      { label: 'Count', field: 'count' },
      { label: 'Note',  field: 'note' },
    ])
    expect(csv).toBe('Name,Count,Note\nalpha,1,first\nbeta,2,')
  })
  it('supports function-typed field accessors', () => {
    const rows: Row[] = [{ name: 'alpha', count: 1, note: null }]
    const csv = toCsvString(rows, [
      { label: 'Upper', field: (r) => r.name.toUpperCase() },
    ])
    expect(csv).toBe('Upper\nALPHA')
  })
  it('escapes commas/quotes in body', () => {
    const rows: Row[] = [{ name: 'has,comma', count: 1, note: 'has "quote"' }]
    const csv = toCsvString(rows, [
      { label: 'Name', field: 'name' },
      { label: 'Count', field: 'count' },
      { label: 'Note', field: 'note' },
    ])
    expect(csv).toBe('Name,Count,Note\n"has,comma",1,"has ""quote"""')
  })
  it('escapes commas/quotes in headers', () => {
    const rows: { v: number }[] = [{ v: 1 }]
    const csv = toCsvString(rows, [{ label: 'Has,Comma', field: 'v' }])
    expect(csv).toBe('"Has,Comma"\n1')
  })
  it('returns just the header when rows is empty', () => {
    const csv = toCsvString([] as { v: number }[], [{ label: 'V', field: 'v' }])
    expect(csv).toBe('V')
  })
})
