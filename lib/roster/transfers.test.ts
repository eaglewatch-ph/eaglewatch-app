import { it, expect } from 'vitest'
import { buildSourceBalance, filterTransfers, sortTransfers } from './transfers'
import type { RosterCandidate, SourceBalance } from './types'
import type { PoolFigures } from '@/lib/demand/relievers'

// A full PoolFigures (no partial casts): only the fields the roster reads vary.
const pf = (onDuty: number, neededToday: number, status: PoolFigures['status']): PoolFigures => ({
  k: 4, onDuty, incoming: 0, neededTodayRegular: neededToday, augToday: 0, neededToday,
  regularGap: onDuty - neededToday, cushion: Math.max(0, onDuty - neededToday),
  regRelieverFrac: 0, redRelieverFrac: 0, relieverDemandFrac: 0, relieversNeeded: 0, lackingRelievers: 0,
  status, requiredRegularWeek: neededToday, todayRed: 0, mddbdo: null, mddbdoState: 'undefined',
})

it('buildSourceBalance computes after = before-1 and breaksSource', () => {
  const b = buildSourceBalance('d1', 'Site A', pf(35, 32, 'EXCESS'))
  expect(b.onDutyAfter).toBe(34)
  expect(b.breaksSource).toBe(false)
  const b2 = buildSourceBalance('d2', 'Site B', pf(32, 32, 'COMPLETE'))
  expect(b2.breaksSource).toBe(true) // 31 < 32
})

it('source balance uses the pool: a guard leaving a sub that is pooled with a well-staffed main does not break the source', () => {
  expect(buildSourceBalance('s', 'S (pooled with M)', pf(12, 10, 'EXCESS'))).toMatchObject({
    detachmentName: 'S (pooled with M)', onDutyBefore: 12, onDutyAfter: 11, requiredManpower: 10,
    breaksSource: false, relieverStatus: 'EXCESS',
  })
})

const cand = (id: string, status: SourceBalance['relieverStatus'], oq: boolean, fit: number): RosterCandidate =>
  ({ guardId: id, fullName: id, group: 'transfer', overqualifiedAtSource: oq,
     fit: { overall: fit } as any,
     sourceBalance: { relieverStatus: status } as SourceBalance } as any)

it('filterTransfers surplus keeps only EXCESS sources', () => {
  const out = filterTransfers([cand('a', 'EXCESS', false, 90), cand('b', 'LACKING', false, 95)], 'surplus')
  expect(out.map((c) => c.guardId)).toEqual(['a'])
})
it('filterTransfers any keeps all', () => {
  expect(filterTransfers([cand('a', 'EXCESS', false, 90), cand('b', 'LACKING', false, 95)], 'any')).toHaveLength(2)
})
it('sortTransfers puts over-qualified first, then fit desc', () => {
  const out = sortTransfers([cand('a', 'EXCESS', false, 95), cand('b', 'EXCESS', true, 80)])
  expect(out.map((c) => c.guardId)).toEqual(['b', 'a'])
})
