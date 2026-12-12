import { describe, it, expect } from 'vitest'
import { parseSort } from '@/lib/queue-page/sort'
import { parseSort as parseMovementSort } from '@/lib/movements/sort-state'

// Next.js hands a repeated search param (`?psort=a:asc&psort=b:desc`) to the
// page as an array. Both parsers must treat it as "no sort" (default order)
// instead of throwing from `.split` and failing the whole server render (#2654).
describe.each([
  ['lib/queue-page/sort', parseSort as (raw: unknown) => unknown],
  ['lib/movements/sort-state', parseMovementSort as (raw: unknown) => unknown],
])('parseSort (%s)', (_name, parse) => {
  it('parses key:dir', () => {
    expect(parse('name:asc')).toEqual({ key: 'name', dir: 'asc' })
  })

  it('returns null for empty, malformed or missing values', () => {
    expect(parse(undefined)).toBeNull()
    expect(parse(null)).toBeNull()
    expect(parse('')).toBeNull()
    expect(parse('name')).toBeNull()
    expect(parse('name:sideways')).toBeNull()
  })

  it('an array value (repeated param) returns null instead of throwing', () => {
    expect(parse(['name:asc', 'date:desc'])).toBeNull()
    expect(parse(['name:asc'])).toBeNull()
  })
})
