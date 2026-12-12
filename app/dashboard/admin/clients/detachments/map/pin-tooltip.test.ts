import { describe, it, expect } from 'vitest'
import { pinTooltipText } from './pin-tooltip'

describe('pinTooltipText', () => {
  it('name only when no coverage numbers', () => {
    expect(pinTooltipText({ name: 'Glorietta BPO 5', coverage: undefined })).toBe('Glorietta BPO 5')
  })
  it('name only when authorized is zero', () => {
    expect(pinTooltipText({ name: 'X', coverage: { onDuty: 0, authorized: 0 } })).toBe('X')
  })
  it('name + coverage when short', () => {
    expect(pinTooltipText({ name: 'Eton', coverage: { onDuty: 8, authorized: 12 } }))
      .toBe('Eton · On duty 8/12 · 4 short')
  })
  it('name + coverage with no short clause when fully manned', () => {
    expect(pinTooltipText({ name: 'Eton', coverage: { onDuty: 12, authorized: 12 } }))
      .toBe('Eton · On duty 12/12')
  })
  it('never shows negative short (surplus on day-off)', () => {
    expect(pinTooltipText({ name: 'Eton', coverage: { onDuty: 15, authorized: 12 } }))
      .toBe('Eton · On duty 15/12')
  })

  it('workforce: single bucket', () => {
    expect(pinTooltipText({ name: 'Cyberpod', composition: [{ key: 'deployed', color: '#16a34a', count: 12 }] }))
      .toBe('Cyberpod · 12 Deployed')
  })
  it('workforce: multiple buckets in composition order', () => {
    expect(pinTooltipText({
      name: 'Cyberpod',
      composition: [
        { key: 'deployed', color: '#16a34a', count: 12 },
        { key: 'tempOut', color: '#f59e0b', count: 3 },
        { key: 'rtb', color: '#dc2626', count: 1 },
      ],
    })).toBe('Cyberpod · 12 Deployed · 3 Temp out · 1 RTB')
  })
  it('workforce: all four buckets incl. perm out', () => {
    expect(pinTooltipText({
      name: 'Hub',
      composition: [
        { key: 'deployed', color: '#16a34a', count: 20 },
        { key: 'tempOut', color: '#f59e0b', count: 4 },
        { key: 'rtb', color: '#dc2626', count: 2 },
        { key: 'permOut', color: '#64748b', count: 3 },
      ],
    })).toBe('Hub · 20 Deployed · 4 Temp out · 2 RTB · 3 Perm out')
  })
  it('workforce: appends stale RTB flag', () => {
    expect(pinTooltipText({
      name: 'Cyberpod',
      composition: [{ key: 'rtb', color: '#dc2626', count: 4 }],
      staleRtb: 2,
    })).toBe('Cyberpod · 4 RTB · ⚠ 2 RTB stale')
  })
  it('workforce: empty sentinel → name only', () => {
    expect(pinTooltipText({ name: 'Cyberpod', composition: [{ key: 'empty', color: '#e2e8f0', count: 0 }] }))
      .toBe('Cyberpod')
  })
  it('coverage wins when both coverage and composition present', () => {
    expect(pinTooltipText({
      name: 'Eton',
      coverage: { onDuty: 8, authorized: 12 },
      composition: [{ key: 'deployed', color: '#16a34a', count: 5 }],
    })).toBe('Eton · On duty 8/12 · 4 short')
  })
})
