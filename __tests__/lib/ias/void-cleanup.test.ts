import { describe, it, expect } from 'vitest'
import { planVoidCleanup } from '@/lib/ias/void-cleanup'

describe('planVoidCleanup', () => {
  it('single_post → delete the escalation row', () => {
    expect(planVoidCleanup({ source_type: 'single_post_recon', parent_movement_id: null }))
      .toEqual({ kind: 'single_post' })
  })
  it('biometric → reset the violation to pending', () => {
    expect(planVoidCleanup({ source_type: 'biometric_violation', parent_movement_id: null }))
      .toEqual({ kind: 'biometric' })
  })
  it('RBTD (parent movement set) → unlink + warn', () => {
    const p = planVoidCleanup({ source_type: null, parent_movement_id: 'mv1' })
    expect(p.kind).toBe('rbtd')
    if (p.kind === 'rbtd') expect(p.warn).toMatch(/movement/i)
  })
  it('standalone / no source → no cleanup', () => {
    expect(planVoidCleanup({ source_type: 'standalone', parent_movement_id: null }))
      .toEqual({ kind: 'none' })
    expect(planVoidCleanup({ source_type: null, parent_movement_id: null }))
      .toEqual({ kind: 'none' })
  })
})
