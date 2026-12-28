import { describe, it, expect } from 'vitest'
import {
  evaluateGate, isDutySafePath, encodeGate, decodeGate, toGateInputs,
  type GateInputs, type GateMode,
} from './gate'

const NOW = Date.parse('2026-06-18T00:00:00Z')
const base = (over: Partial<GateInputs>): GateInputs => ({
  mode: 'soft',
  employeeType: 'guard',
  employeeStatus: 'new_guard',
  defaultEnrollmentStatus: 'in_progress',
  defaultEnrollmentAssignedAt: '2026-06-10T00:00:00Z', // 8 days before NOW
  hasPublishedRequired: true,
  softDeadlineDays: 14,
  now: NOW,
  ...over,
})

describe('evaluateGate — §5 matrix', () => {
  it('off mode → inert', () => {
    const d = evaluateGate(base({ mode: 'off' }))
    expect(d).toMatchObject({ applies: false, locked: false, showBanner: false, complete: true })
  })
  it('soft + in-process incomplete → banner, no lock', () => {
    const d = evaluateGate(base({ mode: 'soft' }))
    expect(d.locked).toBe(false)
    expect(d.showBanner).toBe(true)
  })
  it('soft + no enrollment row → still banner (incomplete)', () => {
    const d = evaluateGate(base({ defaultEnrollmentStatus: null, defaultEnrollmentAssignedAt: null }))
    expect(d.showBanner).toBe(true)
    expect(d.daysRemaining).toBeNull()
    expect(d.deadlinePassed).toBe(false)
  })
  it('soft + deployed (on_duty) incomplete → banner', () => {
    const d = evaluateGate(base({ employeeStatus: 'on_duty' }))
    expect(d.showBanner).toBe(true)
    expect(d.locked).toBe(false)
  })
  it('soft + complete → nothing', () => {
    const d = evaluateGate(base({ defaultEnrollmentStatus: 'complete' }))
    expect(d).toMatchObject({ applies: false, complete: true, showBanner: false, locked: false })
  })
  it('soft + no published required → inert', () => {
    const d = evaluateGate(base({ hasPublishedRequired: false }))
    expect(d.applies).toBe(false)
    expect(d.showBanner).toBe(false)
  })
  it('hard + in-process incomplete → locked AND banner', () => {
    const d = evaluateGate(base({ mode: 'hard' }))
    expect(d.locked).toBe(true)
    expect(d.showBanner).toBe(true)
  })
  it('hard + deployed (on_duty) incomplete → banner, NEVER locked (D3)', () => {
    const d = evaluateGate(base({ mode: 'hard', employeeStatus: 'on_duty' }))
    expect(d.locked).toBe(false)
    expect(d.showBanner).toBe(true)
  })
  it('hard + complete → nothing', () => {
    const d = evaluateGate(base({ mode: 'hard', defaultEnrollmentStatus: 'complete' }))
    expect(d.locked).toBe(false)
    expect(d.showBanner).toBe(false)
  })
  it('hard + supervisor → never gated', () => {
    const d = evaluateGate(base({ mode: 'hard', employeeType: 'supervisor' }))
    expect(d.applies).toBe(false)
  })
  it('hard + reserve status → neither cohort → no gate', () => {
    const d = evaluateGate(base({ mode: 'hard', employeeStatus: 'reserve' }))
    expect(d.locked).toBe(false)
    expect(d.showBanner).toBe(false)
  })
  it('null employeeType → never gated', () => {
    const d = evaluateGate(base({ employeeType: null }))
    expect(d.applies).toBe(false)
  })
})

describe('evaluateGate — deadline math', () => {
  it('computes daysRemaining (assigned 8d ago, 14d deadline → 6 left)', () => {
    const d = evaluateGate(base({}))
    expect(d.daysRemaining).toBe(6)
    expect(d.deadlinePassed).toBe(false)
  })
  it('flags deadlinePassed when now is past assigned + softDeadlineDays', () => {
    const d = evaluateGate(base({ defaultEnrollmentAssignedAt: '2026-05-01T00:00:00Z' }))
    expect(d.deadlinePassed).toBe(true)
    expect(d.daysRemaining!).toBeLessThan(0)
  })
  it('no assigned date → null daysRemaining, not passed', () => {
    const d = evaluateGate(base({ defaultEnrollmentAssignedAt: null }))
    expect(d.daysRemaining).toBeNull()
    expect(d.deadlinePassed).toBe(false)
  })
})

describe('isDutySafePath', () => {
  it.each([
    '/dashboard/training',
    '/dashboard/training/module/123',
    '/dashboard/reports/guard',
    '/dashboard/reports/guard/soundoff',
    '/dashboard/reports/guard/guide',            // Guard Guide home
    '/dashboard/reports/guard/guide/start-of-shift', // Guard Guide section
    '/dashboard/settings',
    '/dashboard/settings/notifications',
    '/dashboard/notifications',
    '/dashboard/moved', // the move's identity check (#397): a locked guard must still be asked before going on
  ])('allows duty-safe path %s', (p) => expect(isDutySafePath(p)).toBe(true))

  it.each([
    '/dashboard',
    '/dashboard/admin',
    '/dashboard/reports/securityassistant',
    '/dashboard/trainingX',          // must NOT false-match the training prefix
    '/dashboard/settingsX',
  ])('blocks non-duty path %s', (p) => expect(isDutySafePath(p)).toBe(false))
})

describe('encodeGate / decodeGate round-trip', () => {
  it('round-trips soft with days + not-passed', () => {
    const enc = encodeGate('soft', evaluateGate(base({})))
    expect(enc).toBe('soft|6|0')
    expect(decodeGate(enc)).toEqual({ mode: 'soft', daysRemaining: 6, deadlinePassed: false })
  })
  it('round-trips null daysRemaining', () => {
    const enc = encodeGate('soft', evaluateGate(base({ defaultEnrollmentAssignedAt: null })))
    expect(enc).toBe('soft||0')
    expect(decodeGate(enc)).toEqual({ mode: 'soft', daysRemaining: null, deadlinePassed: false })
  })
  it('decodes deadlinePassed flag', () => {
    expect(decodeGate('hard|-3|1')).toEqual({ mode: 'hard', daysRemaining: -3, deadlinePassed: true })
  })
  it('returns null for empty / malformed input', () => {
    expect(decodeGate(null)).toBeNull()
    expect(decodeGate('')).toBeNull()
    expect(decodeGate('bogus|1|0')).toBeNull()
  })
})

describe('toGateInputs', () => {
  it('maps snake_case RPC row to GateInputs and injects now', () => {
    const inputs = toGateInputs({
      gate_mode: 'hard',
      soft_deadline_days: 14,
      employee_type: 'guard',
      employee_status: 'new_guard',
      default_enrollment_status: 'in_progress',
      default_enrollment_assigned_at: '2026-06-10T00:00:00Z',
      has_published_required: true,
    }, NOW)
    expect(inputs.mode).toBe('hard')
    expect(inputs.now).toBe(NOW)
    expect(inputs.hasPublishedRequired).toBe(true)
  })
  it('defaults a null/garbage row to a safe soft-inert shape', () => {
    const inputs = toGateInputs(null, NOW)
    expect(inputs.mode).toBe('soft')
    expect(inputs.employeeType).toBeNull()
    expect(inputs.hasPublishedRequired).toBe(false) // → inert until proven otherwise
    expect(inputs.softDeadlineDays).toBe(14)
  })
})
