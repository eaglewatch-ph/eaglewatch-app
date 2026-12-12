import { describe, it, expect } from 'vitest'
import { openRegenDetSet } from '@/lib/ddo/regen'

describe('openRegenDetSet', () => {
  it('builds a unique set of detachment ids from open-request rows', () => {
    const set = openRegenDetSet([
      { detachment_id: 'd1' }, { detachment_id: 'd2' }, { detachment_id: 'd1' },
    ])
    expect([...set].sort()).toEqual(['d1', 'd2'])
  })
  it('handles an empty list', () => {
    expect(openRegenDetSet([]).size).toBe(0)
  })
})
