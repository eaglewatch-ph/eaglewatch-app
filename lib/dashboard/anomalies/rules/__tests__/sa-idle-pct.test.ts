import { describe, it, expect } from 'vitest'
import { idleOffenders } from '../sa-idle-pct'

const entry = (saId: string, workedMins: number, idleMins: number, dutyCount: number) =>
  [saId, { totals: { workedMins, idleMins, openDutyCount: 0 }, duties: Array(dutyCount).fill({}) }] as const

describe('idleOffenders', () => {
  it('flags SAs at/over the threshold, sorted worst-first', () => {
    const map = new Map([entry('a', 600, 420, 2), entry('b', 600, 180, 2), entry('c', 600, 360, 2)])
    expect(idleOffenders(map as any, 60)).toEqual([
      { saId: 'a', idlePct: 70, workedMins: 600 },
      { saId: 'c', idlePct: 60, workedMins: 600 },
    ])
  })
  it('threshold 0 disables the rule entirely', () => {
    const map = new Map([entry('a', 600, 600, 2)])
    expect(idleOffenders(map as any, 0)).toEqual([])
  })
  it('skips SAs with no duties or zero worked time (no signal)', () => {
    const map = new Map([entry('a', 0, 0, 0)])
    expect(idleOffenders(map as any, 60)).toEqual([])
  })
})
