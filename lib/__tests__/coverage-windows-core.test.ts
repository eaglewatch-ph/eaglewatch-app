import { describe, it, expect } from 'vitest'
import { isCoveredOn, coveredDetachmentIdsOverlapping, coversInstant, type CoverageWindow } from '../coverage-windows-core'

const W: CoverageWindow[] = [
  { detachmentId: 'b', from: '2026-11-10', until: '2026-11-12' },
  { detachmentId: 'c', from: '2026-10-01', until: '2026-10-05' },
]

describe('coverage window arithmetic (the app twin of the RLS coverage arm)', () => {
  it('is inclusive at both ends and per detachment', () => {
    expect(isCoveredOn(W, 'b', '2026-11-10')).toBe(true)
    expect(isCoveredOn(W, 'b', '2026-11-12')).toBe(true)
    expect(isCoveredOn(W, 'b', '2026-11-09')).toBe(false)
    expect(isCoveredOn(W, 'b', '2026-11-13')).toBe(false)
    expect(isCoveredOn(W, 'a', '2026-11-11')).toBe(false)
  })

  it('tests the MANILA date of an instant, not the UTC date', () => {
    // 2026-11-12T17:00Z is 2026-11-13 01:00 in Manila: outside the window although the UTC date is the 12th.
    expect(coversInstant(W, 'b', '2026-11-12T17:00:00Z')).toBe(false)
    // 2026-11-10T17:00Z is 2026-11-11 01:00 in Manila: inside.
    expect(coversInstant(W, 'b', '2026-11-10T17:00:00Z')).toBe(true)
    // 2026-11-09T17:00Z is 2026-11-10 01:00 in Manila: the first covered day (UTC date is the 9th, before the window).
    expect(coversInstant(W, 'b', '2026-11-09T17:00:00Z')).toBe(true)
    expect(coversInstant(W, null, '2026-11-11T00:00:00Z')).toBe(false)
    expect(coversInstant(W, 'b', null)).toBe(false)
  })

  it('lists the sites whose window overlaps a period (past windows included)', () => {
    expect(coveredDetachmentIdsOverlapping(W, '2026-11-01', '2026-11-30')).toEqual(['b'])
    expect(coveredDetachmentIdsOverlapping(W, '2026-11-12', '2026-11-20')).toEqual(['b'])
    expect(coveredDetachmentIdsOverlapping(W, '2026-11-13', '2026-11-20')).toEqual([])
    expect(coveredDetachmentIdsOverlapping(W, '2026-09-01', '2026-12-01').sort()).toEqual(['b', 'c'])
  })
})
