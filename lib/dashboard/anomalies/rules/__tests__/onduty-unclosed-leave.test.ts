import { describe, it, expect } from 'vitest'
import {
  classifyOverdueGuardStatus,
  onDutyUnclosedSeverity,
} from '../onduty-unclosed-leave'

describe('classifyOverdueGuardStatus', () => {
  it('auto_close for on_duty (the sweep + anomaly cohort)', () => {
    expect(classifyOverdueGuardStatus('on_duty')).toBe('auto_close')
  })
  it('needs_review for borrowed (lifecycle owned by Borrowed tab)', () => {
    expect(classifyOverdueGuardStatus('borrowed')).toBe('needs_review')
  })
  it('needs_review for issued_assignment_order (arrival flow owns it)', () => {
    expect(classifyOverdueGuardStatus('issued_assignment_order')).toBe('needs_review')
  })
  it('genuinely_out for leave/AWOL statuses (view working as intended)', () => {
    expect(classifyOverdueGuardStatus('on_sick_leave')).toBe('genuinely_out')
    expect(classifyOverdueGuardStatus('awol_unverified')).toBe('genuinely_out')
    expect(classifyOverdueGuardStatus('dismissed')).toBe('genuinely_out')
  })
  it('genuinely_out for null/undefined (missing employee row)', () => {
    expect(classifyOverdueGuardStatus(null)).toBe('genuinely_out')
    expect(classifyOverdueGuardStatus(undefined)).toBe('genuinely_out')
  })
})

describe('onDutyUnclosedSeverity', () => {
  it('ok at zero', () => expect(onDutyUnclosedSeverity(0)).toBe('ok'))
  it('warn when any exist', () => expect(onDutyUnclosedSeverity(1)).toBe('warn'))
})
