import { describe, it, expect } from 'vitest'
import { isBacklogged } from '../backlog'

describe('isBacklogged', () => {
  it('true when older than 7 days', () => { expect(isBacklogged('2026-05-20T00:00:00Z', '2026-05-30')).toBe(true) })
  it('false when within 7 days', () => { expect(isBacklogged('2026-05-29T00:00:00Z', '2026-05-30')).toBe(false) })
})
