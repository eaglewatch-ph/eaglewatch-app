// lib/dashboard/health/__tests__/hiring.test.ts
import { describe, it, expect } from 'vitest'
import { buildHiringStages } from '../cards/hiring'

describe('buildHiringStages', () => {
  it('produces exactly 4 stages in pipeline order', () => {
    const stages = buildHiringStages([2, 1, 4, 3])
    expect(stages).toHaveLength(4)
    expect(stages.map(s => s.label)).toEqual([
      'For Interview', 'OJT / Training', 'Assignment Order Issued', 'On Duty',
    ])
  })
  it('index-aligns counts with stages', () => {
    const stages = buildHiringStages([2, 1, 4, 3])
    expect(stages[0].count).toBe(2)
    expect(stages[1].count).toBe(1)
    expect(stages[2].count).toBe(4)
    expect(stages[3].count).toBe(3)
  })
  it('zero-fills missing counts', () => {
    const stages = buildHiringStages([5])
    expect(stages[1].count).toBe(0)
    expect(stages[3].count).toBe(0)
  })
})
