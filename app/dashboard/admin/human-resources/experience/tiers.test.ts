// app/dashboard/admin/human-resources/experience/tiers.test.ts
// Drift guard: MILESTONE_YEARS (lib, canonical) and MILESTONE_TIERS (app,
// presentation) are separate modules by necessity — lib/ can't import from
// app/. Adding a rung to the ladder without a tier row here would render the
// worklist badge and the milestone card's section header as a bare fallback,
// which is exactly the kind of silent gap unit tests should catch.
import { describe, it, expect } from 'vitest'
import { MILESTONE_YEARS } from '@/lib/experience/constants'
import { MILESTONE_TIERS, tierAllowsCertificate } from './tiers'
import { TIER_ON_FOR_TEST } from './awards/AwardsWorklistClient'

describe('MILESTONE_TIERS', () => {
  it('covers every milestone year exactly once', () => {
    const tierYears = MILESTONE_TIERS.map(t => t.years)
    expect([...tierYears].sort((a, b) => a - b)).toEqual([...MILESTONE_YEARS].sort((a, b) => a - b))
    expect(new Set(tierYears).size).toBe(tierYears.length)
  })

  it('is ordered longest-service first (the render order)', () => {
    const years = MILESTONE_TIERS.map(t => t.years)
    expect(years).toEqual([...years].sort((a, b) => b - a))
  })

  it('gives every tier a label and a badge', () => {
    for (const t of MILESTONE_TIERS) {
      expect(t.label).toBe(`${t.years}-year`)
      expect(t.badge).toMatch(/^bg-\S+ text-\S+$/)
    }
  })
})

describe('MILESTONE_YEARS', () => {
  it('is ascending — nextMilestone() takes the first rung above completed years', () => {
    expect([...MILESTONE_YEARS]).toEqual([...MILESTONE_YEARS].sort((a, b) => a - b))
  })
})

describe('MILESTONE_TIERS certificate policy', () => {
  it('withholds the printed certificate only from the 1-year rung', () => {
    const withheld = MILESTONE_TIERS.filter(t => !t.certificate).map(t => t.years)
    expect(withheld).toEqual([1])
  })

  it('tierAllowsCertificate matches the tier table, and defaults unknown rungs to true', () => {
    for (const t of MILESTONE_TIERS) expect(tierAllowsCertificate(t.years)).toBe(t.certificate)
    // A rung nobody has classified yet should print rather than silently withhold.
    expect(tierAllowsCertificate(40)).toBe(true)
  })
})

describe('TIER_ON selected-chip colours', () => {
  // The worklist writes these literally so Tailwind can see them (a composed
  // `data-[state=on]:${badge}` string is never generated). This guards the
  // drift that buys: every tier needs an entry, and it must encode that tier's
  // own badge colours.
  it('covers every tier and matches that tier badge', () => {
    for (const t of MILESTONE_TIERS) {
      const on = TIER_ON_FOR_TEST[t.years]
      expect(on, `no TIER_ON entry for the ${t.years}-year rung`).toBeDefined()
      for (const cls of t.badge.split(' ')) {
        expect(on).toContain(`data-[state=on]:${cls}`)
      }
    }
    expect(Object.keys(TIER_ON_FOR_TEST).length).toBe(MILESTONE_TIERS.length)
  })
})
