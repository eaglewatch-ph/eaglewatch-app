import { describe, it, expect } from 'vitest'
import { pinLabelText } from './pin-label'

describe('pinLabelText', () => {
  it('name only when no coverage and no composition', () => {
    expect(pinLabelText({ name: 'Glorietta BPO 5' })).toBe('Glorietta BPO 5')
  })
  it('name only when authorized is zero', () => {
    expect(pinLabelText({ name: 'X', coverage: { onDuty: 0, authorized: 0 } })).toBe('X')
  })
  it('coverage: compact ratio when fully manned', () => {
    expect(pinLabelText({ name: 'Eton', coverage: { onDuty: 12, authorized: 12 } }))
      .toBe('Eton · 12/12')
  })
  it('coverage: ratio + short clause when undermanned', () => {
    expect(pinLabelText({ name: 'Eton', coverage: { onDuty: 8, authorized: 12 } }))
      .toBe('Eton · 8/12 · 4 short')
  })
  it('coverage: never negative short (day-off surplus)', () => {
    expect(pinLabelText({ name: 'Eton', coverage: { onDuty: 15, authorized: 12 } }))
      .toBe('Eton · 15/12')
  })
  it('workforce: name + dominant bucket (f5)', () => {
    expect(pinLabelText({
      name: 'Cyberpod',
      composition: [
        { key: 'deployed', color: '#16a34a', count: 12 },
        { key: 'tempOut', color: '#f59e0b', count: 3 },
      ],
    })).toBe('Cyberpod · 12 Deployed')
  })
  it('workforce: ignores the empty sentinel', () => {
    expect(pinLabelText({ name: 'Cyberpod', composition: [{ key: 'empty', color: '#e2e8f0', count: 0 }] }))
      .toBe('Cyberpod')
  })
  it('coverage wins over composition', () => {
    expect(pinLabelText({
      name: 'Eton',
      coverage: { onDuty: 8, authorized: 12 },
      composition: [{ key: 'deployed', color: '#16a34a', count: 5 }],
    })).toBe('Eton · 8/12 · 4 short')
  })
})
