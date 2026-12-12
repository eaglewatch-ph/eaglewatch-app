import { describe, it, expect } from 'vitest'
import {
  snapshotFromAtom,
  projectedLackingRegulars,
  projectedLackingRelievers,
  projectMddbdo,
} from '../decision-support-pure'
import type { PoolAtom } from '@/lib/demand/pool-inputs'

const ATOM: PoolAtom = {
  mainId: 'm', memberIds: ['m'], relieverRatio: '4:1', k: 4,
  regDs: 0, regNs: 0, augDs: 0, augNs: 0,
  weekPeakDs: 0, weekPeakNs: 0, weekRedDs: 0, weekRedNs: 0, weekRed: 0,
  todayRedDs: 0, todayRedNs: 0, onDuty: 0, incoming: 0,
}

describe('snapshotFromAtom — §4 figures', () => {
  it('relievers follow §4: floor of weekly demand net of reductions (no more floor(R/K) ignoring reductions)', () => {
    // weekPeakDs 8, weekRed 2, k 4, regDs 8, onDuty 9 → 8/4 − 2/4 = 1.5 → 1 (not floor(8/4) = 2)
    const s = snapshotFromAtom({ ...ATOM, weekPeakDs: 8, weekRed: 2, weekRedDs: 2, regDs: 8, onDuty: 9 }, null)
    expect(s.relieversNeeded).toBe(1)
    expect(s).toMatchObject({
      kind: 'own', neededToday: 8, cushion: 1, relieversExcess: 0, requiredRegularWeek: 8,
      onDutyCount: 9, workRestRatio: 4, poolLabel: null,
    })
  })

  it('neededToday includes today’s temporary augmentation; a lacking pool has no cushion and a negative excess', () => {
    const s = snapshotFromAtom({ ...ATOM, regDs: 6, augDs: 2, weekPeakDs: 6, onDuty: 7 }, 'Pooled: M + 1 sub')
    expect(s).toMatchObject({ neededToday: 8, cushion: 0, relieversNeeded: 1, relieversExcess: -1, poolLabel: 'Pooled: M + 1 sub' })
  })

  it('carries today’s reductions as W and the MDDBDO of the §4 formula (R/(A + W/K))', () => {
    const s = snapshotFromAtom({ ...ATOM, regDs: 8, weekPeakDs: 8, weekRed: 2, weekRedDs: 2, todayRedDs: 2, onDuty: 9 }, null)
    expect(s.dowReductions).toBe(2)
    expect(s.currentMddbdo).toBeCloseTo(8 / (1 + 2 / 4), 10)
  })

  it('no ratio on the main → K 0, no reliever demand, no MDDBDO', () => {
    const s = snapshotFromAtom({ ...ATOM, relieverRatio: null, k: null, regDs: 5, weekPeakDs: 5, onDuty: 5 }, null)
    expect(s).toMatchObject({ workRestRatio: 0, relieversNeeded: 0, currentMddbdo: null })
  })
})

describe('projections', () => {
  it('one guard leaving drops the cushion from 1 to 0 → 1 lacking reliever', () => {
    expect(projectedLackingRelievers({ relieversNeeded: 1, onDutyCount: 9, neededToday: 8, guardsLeaving: 1 })).toBe(1)
  })
  it('a surplus cushion absorbs the leaving guard → 0 lacking relievers', () => {
    expect(projectedLackingRelievers({ relieversNeeded: 1, onDutyCount: 10, neededToday: 8, guardsLeaving: 1 })).toBe(0)
  })
  it('a leaving guard never makes the projected cushion negative', () => {
    expect(projectedLackingRelievers({ relieversNeeded: 2, onDutyCount: 7, neededToday: 8, guardsLeaving: 1 })).toBe(2)
  })
  it('regulars projection uses today’s needed', () => {
    expect(projectedLackingRegulars({ onDutyCount: 8, neededToday: 8, guardsLeaving: 1 })).toBe(1)
    expect(projectedLackingRegulars({ onDutyCount: 9, neededToday: 8, guardsLeaving: 1 })).toBe(0)
  })
  it('projectMddbdo is unchanged: cushion shrinks by the leaving guards; null without K or denominator', () => {
    expect(projectMddbdo({ R: 8, A: 2, W: 2, K: 4, guardsLeaving: 1 })).toBeCloseTo(8 / 1.5, 10)
    expect(projectMddbdo({ R: 8, A: 1, W: 0, K: 4, guardsLeaving: 1 })).toBeNull()
    expect(projectMddbdo({ R: 8, A: 1, W: 0, K: 0, guardsLeaving: 1 })).toBeNull()
  })
})
