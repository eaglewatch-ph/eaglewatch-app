// lib/pagasa/__tests__/types.test.ts
import { describe, it, expect } from 'vitest'
import { quietStatus } from '../types'

describe('quietStatus', () => {
  it('is inactive with no signals and a fetchedAt stamp', () => {
    const s = quietStatus('2026-06-22T00:00:00.000Z')
    expect(s.active).toBe(false)
    expect(s.signals).toEqual([])
    expect(s.cyclone).toBeUndefined()
    expect(s.fetchedAt).toBe('2026-06-22T00:00:00.000Z')
  })
})
