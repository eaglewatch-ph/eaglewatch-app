import { describe, it, expect, vi } from 'vitest'
import { summarizeCompliance } from '../soundoff-compliance'

describe('summarizeCompliance', () => {
  it('averages 7-day pct across participating sites and counts those below the bar', () => {
    const out = summarizeCompliance([
      { detachmentId: 'a', pct: 90 },
      { detachmentId: 'b', pct: 60 },
      { detachmentId: 'c', pct: 30 },
      { detachmentId: 'd', pct: null }, // not on the sound-off system → excluded
    ])
    expect(out.participating).toBe(3)
    expect(out.avgPct).toBe(60) // round((90+60+30)/3)
    expect(out.sitesBelowBar).toBe(2) // b(60<70) + c(30<70)
  })

  it('returns null avgPct when no participating sites', () => {
    expect(summarizeCompliance([{ detachmentId: 'x', pct: null }]))
      .toEqual({ participating: 0, avgPct: null, sitesBelowBar: 0 })
  })
})

describe('getSoundoffComplianceForDetachments', () => {
  it('makes one batched read for the whole scope and rolls the same figures up as the per-store helper did', async () => {
    const batch = vi.fn(async (ids: string[]) => Object.fromEntries(ids.map((id, i) => [id, [90, 60, 30, null][i % 4]])))
    vi.doMock('@/lib/detachment-health/soundoff-compliance', () => ({ getDetachmentsSoundoffCompliance7d: batch }))
    vi.resetModules()
    const { getSoundoffComplianceForDetachments } = await import('../soundoff-compliance')
    const out = await getSoundoffComplianceForDetachments(['a', 'b', 'c', 'd'])
    expect(batch).toHaveBeenCalledTimes(1)
    expect(batch).toHaveBeenCalledWith(['a', 'b', 'c', 'd'])
    expect(out).toEqual({ participating: 3, avgPct: 60, sitesBelowBar: 2 })
    vi.doUnmock('@/lib/detachment-health/soundoff-compliance')
  })

  it('an empty scope makes no read', async () => {
    const batch = vi.fn()
    vi.doMock('@/lib/detachment-health/soundoff-compliance', () => ({ getDetachmentsSoundoffCompliance7d: batch }))
    vi.resetModules()
    const { getSoundoffComplianceForDetachments } = await import('../soundoff-compliance')
    expect(await getSoundoffComplianceForDetachments([])).toEqual({ participating: 0, avgPct: null, sitesBelowBar: 0 })
    expect(batch).not.toHaveBeenCalled()
    vi.doUnmock('@/lib/detachment-health/soundoff-compliance')
  })

  it('a failed batch read (every store null) rolls up as no participating sites', async () => {
    const batch = vi.fn(async (ids: string[]) => Object.fromEntries(ids.map((id) => [id, null])))
    vi.doMock('@/lib/detachment-health/soundoff-compliance', () => ({ getDetachmentsSoundoffCompliance7d: batch }))
    vi.resetModules()
    const { getSoundoffComplianceForDetachments } = await import('../soundoff-compliance')
    expect(await getSoundoffComplianceForDetachments(['a', 'b'])).toEqual({ participating: 0, avgPct: null, sitesBelowBar: 0 })
    vi.doUnmock('@/lib/detachment-health/soundoff-compliance')
  })
})
