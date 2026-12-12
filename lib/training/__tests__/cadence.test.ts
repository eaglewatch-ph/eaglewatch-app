import { describe, it, expect } from 'vitest'
import { resolveCadence, candidateRank, type OverrideCandidate } from '@/lib/training/cadence'

const MOD = { value: 12, unit: 'months' as const }
const NONE = { value: null, unit: null }

const cand = (p: Partial<OverrideCandidate>): OverrideCandidate => ({
  scope: 'track', target: 'client', mode: 'interval', value: 90, unit: 'days', ...p,
})

describe('resolveCadence', () => {
  it('falls through to module default when no candidates', () => {
    expect(resolveCadence(MOD, [])).toEqual({ value: 12, unit: 'months', source: 'module' })
  })
  it('returns no recurrence when module default is null and no candidates', () => {
    expect(resolveCadence(NONE, [])).toEqual({ value: null, unit: null, source: 'module' })
  })
  it('client interval override replaces the module default', () => {
    expect(resolveCadence(MOD, [cand({ target: 'client', value: 90, unit: 'days' })]))
      .toEqual({ value: 90, unit: 'days', source: 'client' })
  })
  it('FORCES recurrence on a non-recurring module (Option A)', () => {
    expect(resolveCadence(NONE, [cand({ target: 'client', value: 90, unit: 'days' })]))
      .toEqual({ value: 90, unit: 'days', source: 'client' })
  })
  it('detachment beats client', () => {
    const r = resolveCadence(MOD, [
      cand({ target: 'client', value: 90, unit: 'days' }),
      cand({ target: 'detachment', value: 30, unit: 'days' }),
    ])
    expect(r).toEqual({ value: 30, unit: 'days', source: 'detachment' })
  })
  it('module-specific beats track-level at the same target', () => {
    const r = resolveCadence(MOD, [
      cand({ target: 'client', scope: 'track', value: 90, unit: 'days' }),
      cand({ target: 'client', scope: 'module', value: 30, unit: 'days' }),
    ])
    expect(r).toEqual({ value: 30, unit: 'days', source: 'client' })
  })
  it('detachment+track beats client+module (target dominates scope)', () => {
    const r = resolveCadence(MOD, [
      cand({ target: 'client', scope: 'module', value: 30, unit: 'days' }),
      cand({ target: 'detachment', scope: 'track', value: 60, unit: 'days' }),
    ])
    expect(r).toEqual({ value: 60, unit: 'days', source: 'detachment' })
  })
  it("'never' at the winning level suppresses recurrence", () => {
    const r = resolveCadence(MOD, [cand({ target: 'detachment', mode: 'never', value: null, unit: null })])
    expect(r).toEqual({ value: null, unit: null, source: 'detachment' })
  })
})

describe('candidateRank', () => {
  it('orders det+module < det+track < client+module < client+track', () => {
    expect(candidateRank(cand({ target: 'detachment', scope: 'module' }))).toBe(0)
    expect(candidateRank(cand({ target: 'detachment', scope: 'track' }))).toBe(1)
    expect(candidateRank(cand({ target: 'client', scope: 'module' }))).toBe(2)
    expect(candidateRank(cand({ target: 'client', scope: 'track' }))).toBe(3)
  })
})
