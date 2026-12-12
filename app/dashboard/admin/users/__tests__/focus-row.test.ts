import { describe, expect, it } from 'vitest'
import { pageOfRow } from '../focus-row'

// Failure caught: the notice's login sits on page 2+ of the Unlinked table and the admin lands on page 1 without it.
describe('pageOfRow', () => {
  const ids = Array.from({ length: 25 }, (_, i) => `u${i + 1}`)
  it('returns the 1-based page that holds the row, at the page boundaries', () => {
    expect(pageOfRow(ids, 'u1', 10)).toBe(1)
    expect(pageOfRow(ids, 'u10', 10)).toBe(1)
    expect(pageOfRow(ids, 'u11', 10)).toBe(2)
    expect(pageOfRow(ids, 'u25', 10)).toBe(3)
    expect(pageOfRow(ids, 'u25', 50)).toBe(1)
  })
  it('is null for a row that is not in the list', () => {
    expect(pageOfRow(ids, 'gone', 10)).toBeNull()
  })
})
