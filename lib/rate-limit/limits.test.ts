import { describe, it, expect } from 'vitest'
import { RATE_LIMITS } from './limits'

describe('RATE_LIMITS', () => {
  it('has a share_link_email entry mirroring proposal_email', () => {
    expect(RATE_LIMITS.share_link_email).toEqual({ limit: 10, windowSeconds: 60 })
  })
})
