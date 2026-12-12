import { describe, it, expect } from 'vitest'
import { resolveUirStatsScope } from './scope'

describe('resolveUirStatsScope', () => {
  it('is unscoped for admins', () => {
    expect(resolveUirStatsScope({ isAdmin: true, storeIds: ['s1'], detachmentIds: ['d1'] }))
      .toEqual({ storeIds: null, detachmentIds: null })
  })
  it('copies both id sets for an SA', () => {
    expect(resolveUirStatsScope({ isAdmin: false, storeIds: ['s1', 's2'], detachmentIds: ['d1'] }))
      .toEqual({ storeIds: ['s1', 's2'], detachmentIds: ['d1'] })
  })
  it('gives an SA with nothing assigned an empty (not null) scope', () => {
    expect(resolveUirStatsScope({ isAdmin: false, storeIds: [], detachmentIds: [] }))
      .toEqual({ storeIds: [], detachmentIds: [] })
  })
})
