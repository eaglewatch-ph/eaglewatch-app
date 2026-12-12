import { describe, it, expect } from 'vitest'
import { dmcHrefForPeriod } from '@/lib/dmc/href'

describe('dmcHrefForPeriod', () => {
  const baseArgs = {
    detachmentId: '11111111-1111-1111-1111-111111111111',
    periodStart: '2026-05-01',
    periodEnd: '2026-05-15',
  }

  it('returns McDonalds URL when clientName is "McDonalds"', () => {
    const url = dmcHrefForPeriod({ ...baseArgs, clientName: 'McDonalds' })
    expect(url).toBe(
      '/dashboard/reports/securityassistant/mcdonalds/dtr/dmc?periodStart=2026-05-01&periodEnd=2026-05-15&detachment=11111111-1111-1111-1111-111111111111'
    )
  })

  it('returns Planet Sports URL when clientName is "Planet Sports"', () => {
    const url = dmcHrefForPeriod({ ...baseArgs, clientName: 'Planet Sports' })
    expect(url).toBe(
      '/dashboard/reports/securityassistant/planet-sports/dtr/dmc?periodStart=2026-05-01&periodEnd=2026-05-15&detachment=11111111-1111-1111-1111-111111111111'
    )
  })

  it('returns null for unknown client', () => {
    const url = dmcHrefForPeriod({ ...baseArgs, clientName: 'Some Other Client' })
    expect(url).toBeNull()
  })

  it('returns null when clientName is null', () => {
    const url = dmcHrefForPeriod({ ...baseArgs, clientName: null })
    expect(url).toBeNull()
  })

  it('returns null when detachmentId is null', () => {
    const url = dmcHrefForPeriod({ ...baseArgs, detachmentId: null, clientName: 'McDonalds' })
    expect(url).toBeNull()
  })
})
