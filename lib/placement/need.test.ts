import { describe, it, expect } from 'vitest'
import { needFromPoolFigures } from './need'
import type { PoolFigures } from '@/lib/demand/relievers'

describe('needFromPoolFigures (pooled live path — spec §4)', () => {
  const pf = (over: Partial<PoolFigures> = {}): PoolFigures => ({
    k: 4, onDuty: 35, incoming: 0, neededTodayRegular: 32, augToday: 0, neededToday: 32,
    regularGap: 3, cushion: 3, regRelieverFrac: 8, redRelieverFrac: 0, relieverDemandFrac: 8,
    relieversNeeded: 8, lackingRelievers: 5, status: 'LACKING',
    requiredRegularWeek: 32, todayRed: 0, mddbdo: 10.67, mddbdoState: 'noncompliant', ...over,
  })
  it('excess regulars give 0 regular need; need = lacking relievers; carries display fields + MDDBDO', () => {
    expect(needFromPoolFigures(pf())).toEqual({
      need: 5, regularGap: 0, relieverGap: 5, source: 'live',
      requiredRegulars: 32, onDutyRegulars: 35, requiredRelievers: 8, currentRelievers: 3,
      mddbdo: 10.67, mddbdoState: 'noncompliant', workRestRatio: '4:1',
    })
  })
  it('counts short regulars from a negative pool regularGap (need = guards short + relievers short)', () => {
    const r = needFromPoolFigures(pf({ onDuty: 27, regularGap: -5, cushion: 0, lackingRelievers: 8 }))
    expect(r).toMatchObject({ regularGap: 5, relieverGap: 8, need: 13, currentRelievers: 0 })
  })
  it('a null ratio has no work:rest label', () => {
    expect(needFromPoolFigures(pf({ k: null })).workRestRatio).toBeNull()
  })
})
