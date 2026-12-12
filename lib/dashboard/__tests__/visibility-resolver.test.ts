// lib/dashboard/__tests__/visibility-resolver.test.ts
import { describe, it, expect } from 'vitest'
import { getVisibleCards, isSectionVisible } from '../visibility-resolver'
import type { CardDef, SectionDef } from '../types'

const card = (overrides: Partial<CardDef>): CardDef => ({
  key: 'pending-guard-requests',
  title: 'Test',
  subtitle: 'Test',
  sections: ['deployment'],
  classifications: ['deployment'],
  severity: { warnAt: 10, dangerAt: 30 },
  staleAfterMs: 60_000,
  ...overrides,
})

const profile = (
  classifications: string[],
  roles: string[] = ['admin'],
) => ({ admin_classifications: classifications, roles })

describe('getVisibleCards', () => {
  it('returns all cards for super_admin regardless of classification', () => {
    const cards = [
      card({ key: 'pending-guard-requests', classifications: ['deployment'] }),
      card({ key: 'uirs-open', classifications: ['sa'] }),
    ]
    const p = profile([], ['admin', 'super_admin'])
    expect(getVisibleCards(cards, p).map(c => c.key))
      .toEqual(['pending-guard-requests', 'uirs-open'])
  })

  it('returns cards with no classification scope to every admin', () => {
    const cards = [card({ key: 'pending-guard-requests', classifications: [] })]
    expect(getVisibleCards(cards, profile([]))).toHaveLength(1)
  })

  it('returns only cards whose classifications intersect the profile', () => {
    const cards = [
      card({ key: 'pending-guard-requests', classifications: ['deployment'] }),
      card({ key: 'uirs-open', classifications: ['sa'] }),
      card({ key: 'overdue-nc-tags', classifications: ['discipline'] }),
    ]
    const p = profile(['deployment', 'sa'])
    expect(getVisibleCards(cards, p).map(c => c.key).sort())
      .toEqual(['pending-guard-requests', 'uirs-open'])
  })

  it('returns no scope-gated cards for a department_manager with empty classifications', () => {
    const cards = [
      card({ key: 'pending-guard-requests', classifications: ['deployment'] }),
      card({ key: 'overdue-nc-tags', classifications: [] }),
    ]
    expect(getVisibleCards(cards, profile([])).map(c => c.key))
      .toEqual(['overdue-nc-tags'])
  })

  it('supports cards in multiple sections (returns once)', () => {
    const cards = [
      card({
        key: 'dar-submission-missing',
        sections: ['deployment', 'supervisor'],
        classifications: ['deployment'],
      }),
    ]
    expect(getVisibleCards(cards, profile(['deployment']))).toHaveLength(1)
  })
})

describe('isSectionVisible', () => {
  const section: SectionDef = {
    key: 'sa',
    label: 'Security Assistant',
    icon: 'shield',
    accentColor: 'purple',
    classifications: ['sa'],
  }

  it('returns true for super_admin', () => {
    expect(isSectionVisible(section, profile([], ['admin', 'super_admin']))).toBe(true)
  })

  it('returns true for matching classification', () => {
    expect(isSectionVisible(section, profile(['sa']))).toBe(true)
  })

  it('returns false for non-matching classification', () => {
    expect(isSectionVisible(section, profile(['deployment']))).toBe(false)
  })

  it('returns true when section has no classification scope', () => {
    expect(isSectionVisible({ ...section, classifications: [] }, profile([]))).toBe(true)
  })
})
