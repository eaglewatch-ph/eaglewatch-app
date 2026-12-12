// __tests__/lib/employees/reclassify-pure.test.ts
import { describe, it, expect } from 'vitest'
import { planPromotion, planDemotion } from '@/lib/employees/reclassify-pure'

describe('planPromotion', () => {
  it('guard → supervisor is allowed', () => {
    expect(planPromotion('guard', 'supervisor')).toEqual({ ok: true, toType: 'supervisor', direction: 'promote' })
  })
  it('guard → sa is allowed', () => {
    expect(planPromotion('guard', 'sa')).toEqual({ ok: true, toType: 'sa', direction: 'promote' })
  })
  it('already a supervisor → rejected', () => {
    const r = planPromotion('supervisor', 'supervisor')
    expect(r.ok).toBe(false)
    expect(r.error).toMatch(/only a guard/i)
  })
  it('invalid target role → rejected', () => {
    // @ts-expect-error testing runtime guard
    expect(planPromotion('guard', 'guard').ok).toBe(false)
  })
})

describe('planDemotion', () => {
  it('supervisor → guard is allowed', () => {
    expect(planDemotion('supervisor')).toEqual({ ok: true, toType: 'guard', direction: 'demote' })
  })
  it('sa → guard is allowed', () => {
    expect(planDemotion('sa')).toEqual({ ok: true, toType: 'guard', direction: 'demote' })
  })
  it('already a guard → rejected', () => {
    const r = planDemotion('guard')
    expect(r.ok).toBe(false)
    expect(r.error).toMatch(/supervisor or sa/i)
  })
})
