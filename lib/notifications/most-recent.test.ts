import { describe, it, expect } from 'vitest'
import { mostRecent } from './most-recent'

describe('mostRecent', () => {
  it('null/null → null', () => expect(mostRecent(null, null)).toBeNull())
  it('one null → the other', () => {
    expect(mostRecent('2026-06-01T00:00:00Z', null)).toBe('2026-06-01T00:00:00Z')
    expect(mostRecent(null, '2026-06-01T00:00:00Z')).toBe('2026-06-01T00:00:00Z')
  })
  it('picks the later ISO', () => {
    expect(mostRecent('2026-06-01T00:00:00Z', '2026-06-02T00:00:00Z')).toBe('2026-06-02T00:00:00Z')
  })
})
