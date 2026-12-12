import { describe, it, expect } from 'vitest'
import { selectFlipTargets, AWOL_SCREEN } from './awol-sweep'

const emp = (status: string) => ({ status, detachment_id: 'd1' })

describe('selectFlipTargets', () => {
  it('flips a guard still on the exact overdue leave', () => {
    const r = [{ id: 'm1', guard_id: 'g1', movement_type: 'on_sick_leave', created_at: '2026-06-01', effective_date: '2026-05-25', expected_return: '2026-06-01', detachment_id: 'd1' }]
    const out = selectFlipTargets(r as any, new Map([['g1', emp('on_sick_leave')]]) as any)
    expect(out.flip.map(t => t.guardId)).toEqual(['g1'])
    expect(out.flip[0].sourceMovementId).toBe('m1')
    expect(out.flip[0].leave).toBe('on_sick_leave')
  })

  it('skips a guard whose status is a DIFFERENT active leave (cross-leave) and logs it', () => {
    const r = [{ id: 'm1', guard_id: 'g1', movement_type: 'on_vacation_leave', created_at: '2026-06-01', effective_date: '2026-05-25', expected_return: '2026-06-01', detachment_id: 'd1' }]
    const out = selectFlipTargets(r as any, new Map([['g1', emp('on_sick_leave')]]) as any)
    expect(out.flip).toHaveLength(0)
    expect(out.skippedCrossLeave.map(s => s.guardId)).toEqual(['g1'])
    expect(out.skippedCrossLeave[0]).toMatchObject({ status: 'on_sick_leave', overdueLeave: 'on_vacation_leave' })
  })

  it('skips already-awol / exited statuses (idempotency + exit screen)', () => {
    const r = [{ id: 'm1', guard_id: 'g1', movement_type: 'on_sick_leave', created_at: '2026-06-01' }]
    for (const s of AWOL_SCREEN) {
      const out = selectFlipTargets(r as any, new Map([['g1', emp(s)]]) as any)
      expect(out.flip).toHaveLength(0)
      // a screened status is not a cross-leave either — it's silently skipped
      expect(out.skippedCrossLeave).toHaveLength(0)
    }
  })

  it('skips a guard who already returned to on_duty (returned-not-closed)', () => {
    const r = [{ id: 'm1', guard_id: 'g1', movement_type: 'on_sick_leave', created_at: '2026-06-01' }]
    const out = selectFlipTargets(r as any, new Map([['g1', emp('on_duty')]]) as any)
    expect(out.flip).toHaveLength(0)
    // on_duty is a cross-status (status !== leave, not screened) → flagged for review
    expect(out.skippedCrossLeave.map(s => s.guardId)).toEqual(['g1'])
  })

  it('skips a guard with no employee record', () => {
    const r = [{ id: 'm1', guard_id: 'gX', movement_type: 'on_sick_leave', created_at: '2026-06-01' }]
    const out = selectFlipTargets(r as any, new Map() as any)
    expect(out.flip).toHaveLength(0)
    expect(out.skippedCrossLeave).toHaveLength(0)
  })

  it('flips ONCE per guard, picking the latest created_at source', () => {
    const r = [
      { id: 'mA', guard_id: 'g1', movement_type: 'on_sick_leave', created_at: '2026-05-20', expected_return: '2026-05-25' },
      { id: 'mB', guard_id: 'g1', movement_type: 'on_sick_leave', created_at: '2026-06-01', expected_return: '2026-06-05' },
    ]
    const out = selectFlipTargets(r as any, new Map([['g1', emp('on_sick_leave')]]) as any)
    expect(out.flip).toHaveLength(1)
    expect(out.flip[0].sourceMovementId).toBe('mB')
    expect(out.flip[0].end).toBe('2026-06-05')
  })

  it('handles multiple distinct guards independently', () => {
    const r = [
      { id: 'm1', guard_id: 'g1', movement_type: 'on_sick_leave', created_at: '2026-06-01' },
      { id: 'm2', guard_id: 'g2', movement_type: 'on_emergency_leave', created_at: '2026-06-01' },
      { id: 'm3', guard_id: 'g3', movement_type: 'on_vacation_leave', created_at: '2026-06-01' },
    ]
    const out = selectFlipTargets(r as any, new Map([
      ['g1', emp('on_sick_leave')],       // flips
      ['g2', emp('awol_unverified')],      // screened
      ['g3', emp('on_duty')],              // cross-status → review
    ]) as any)
    expect(out.flip.map(t => t.guardId)).toEqual(['g1'])
    expect(out.skippedCrossLeave.map(s => s.guardId)).toEqual(['g3'])
  })
})
