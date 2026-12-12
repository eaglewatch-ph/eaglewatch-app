import { describe, it, expect } from 'vitest'
import { effectiveStatus, staffCounts, staffCountsByDetachment, type StaffRow } from './on-duty'

const row = (over: Partial<StaffRow>): StaffRow => ({ id: crypto.randomUUID(), detachment_id: 'D', employee_type: 'guard', status: 'on_duty', ...over })
const NONE = { overdueIds: new Set<string>(), mainOfficeId: 'HQ' }

describe('effectiveStatus', () => {
  it('flips an overdue guard to awol_unverified, else keeps the stored status', () => {
    expect(effectiveStatus('on_sick_leave', true)).toBe('awol_unverified')
    expect(effectiveStatus('on_duty', false)).toBe('on_duty')
  })
})

describe('staffCounts — D3 / D4', () => {
  it('counts guards + supervisors on_duty or borrowed', () => {
    const r = staffCounts([row({}), row({ employee_type: 'supervisor' }), row({ status: 'borrowed' })], NONE)
    expect(r).toEqual({ onDuty: 3, incoming: 0 })
  })
  it('never counts office staff; counts an SA only at the main office', () => {
    const r = staffCounts([
      row({ employee_type: 'office' }),
      row({ employee_type: 'sa', detachment_id: 'D' }),
      row({ employee_type: 'sa', detachment_id: 'HQ' }),
    ], NONE)
    expect(r.onDuty).toBe(1)
  })
  it('counts no SA anywhere when no main office is set', () => {
    expect(staffCounts([row({ employee_type: 'sa', detachment_id: 'HQ' })], { ...NONE, mainOfficeId: null }).onDuty).toBe(0)
  })
  it('IAO is incoming, never on duty; assignment_order is neither', () => {
    const r = staffCounts([row({ status: 'issued_assignment_order' }), row({ status: 'assignment_order' })], NONE)
    expect(r).toEqual({ onDuty: 0, incoming: 1 })
  })
  it('an overdue guard stored on_duty is not on duty', () => {
    const g = row({})
    expect(staffCounts([g], { ...NONE, overdueIds: new Set([g.id]) }).onDuty).toBe(0)
  })
  it('groups by detachment', () => {
    const m = staffCountsByDetachment([row({ detachment_id: 'A' }), row({ detachment_id: 'B' }), row({ detachment_id: 'B', status: 'issued_assignment_order' })], NONE)
    expect(m.get('A')).toEqual({ onDuty: 1, incoming: 0 })
    expect(m.get('B')).toEqual({ onDuty: 1, incoming: 1 })
  })
})
