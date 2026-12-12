// lib/dashboard/health/__tests__/donut.test.ts
import { describe, it, expect } from 'vitest'
import { buildDonut } from '../cards/donut'

describe('buildDonut', () => {
  const counts = { tier1: 120, tier2: 6800, tier3: 240, tier4: 4100 }

  it('produces exactly 4 segments in tier order', () => {
    const { segments } = buildDonut(counts)
    expect(segments.map(s => s.colorKey)).toEqual(['tier1', 'tier2', 'tier3', 'tier4'])
  })
  it('maps each tier count onto its segment', () => {
    const { segments } = buildDonut(counts)
    expect(segments.find(s => s.colorKey === 'tier1')?.count).toBe(120)
    expect(segments.find(s => s.colorKey === 'tier2')?.count).toBe(6800)
    expect(segments.find(s => s.colorKey === 'tier3')?.count).toBe(240)
    expect(segments.find(s => s.colorKey === 'tier4')?.count).toBe(4100)
  })
  it('activeTotal = Tier II + Tier III (active workforce = everyone except terminal/in-process)', () => {
    const { activeTotal } = buildDonut(counts)
    expect(activeTotal).toBe(6800 + 240)
  })
  it('handles all-zero counts', () => {
    const { segments, activeTotal } = buildDonut({ tier1: 0, tier2: 0, tier3: 0, tier4: 0 })
    expect(segments.every(s => s.count === 0)).toBe(true)
    expect(activeTotal).toBe(0)
  })
})
