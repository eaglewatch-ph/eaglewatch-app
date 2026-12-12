import { describe, it, expect } from 'vitest'
import { describeOrphan } from '../orphaned-accounts'

describe('describeOrphan', () => {
  it('uses the date-only portion of the timestamp', () => {
    expect(describeOrphan('2026-06-16T04:56:25.366087+00')).toBe(
      'Signed up 2026-06-16 · no account record — cannot finish login',
    )
  })

  it('falls back gracefully when the timestamp is empty', () => {
    expect(describeOrphan('')).toBe(
      'Signed up unknown date · no account record — cannot finish login',
    )
  })
})
