import { describe, it, expect } from 'vitest'
import { kpiDeltas } from './deltas'
import { NBSP } from './format'
import { FIXTURE } from './__fixtures__/result'

describe('kpiDeltas', () => {
  it('more incidents is bad, faster resolution is good, more within target is good', () => {
    const prev = { ...FIXTURE, kpis: { ...FIXTURE.kpis, total: 78, ttr_p50_d: 12, within_target: 30, resolved_n: 62 } }
    const d = kpiDeltas(FIXTURE, prev)
    expect(d.total?.tone).toBe('bad')
    expect(d.total?.text).toContain(`18${NBSP}%`)
    expect(d.ttr_p50_d?.tone).toBe('good')
    expect(d.ttr_p50_d?.text).toMatch(/faster/)
    expect(d.within_target_share?.tone).toBe('good')
    expect(kpiDeltas(FIXTURE, null).total).toBeNull()
  })
})
