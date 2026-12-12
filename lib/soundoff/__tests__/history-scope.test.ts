import { describe, it, expect } from 'vitest'
import { soundoffHistoryScope } from '../history-scope'

describe('soundoffHistoryScope', () => {
  it('plain guards see only their own submissions (no broad view, no scoping)', () => {
    const s = soundoffHistoryScope(['guard'])
    expect(s.canSeeAll).toBe(false)
    expect(s.scopeToAssigned).toBe(false)
    expect(s.isGuard).toBe(true)
    expect(s.isTrueAdmin).toBe(false)
  })

  it('supervisors see the broad history BUT scoped to their assigned detachments', () => {
    // This is the regression guard: an SO (supervisor) must be scoped.
    const s = soundoffHistoryScope(['guard', 'supervisor'])
    expect(s.canSeeAll).toBe(true)
    expect(s.scopeToAssigned).toBe(true)
    // A supervisor is NOT the admin tier: edit / void rights are per row (staff-write-access), not a role flag.
    expect(s.isTrueAdmin).toBe(false)
  })

  it('security assistants are also scoped to their assignments', () => {
    // SAs carry both 'sa' and 'supervisor' in roles; still scoped.
    const s = soundoffHistoryScope(['guard', 'supervisor', 'sa'])
    expect(s.canSeeAll).toBe(true)
    expect(s.scopeToAssigned).toBe(true)
    expect(s.isSA).toBe(true)
  })

  it('true admins see every detachment (never scoped)', () => {
    const s = soundoffHistoryScope(['admin', 'supervisor', 'guard'])
    expect(s.canSeeAll).toBe(true)
    expect(s.scopeToAssigned).toBe(false)
    expect(s.isTrueAdmin).toBe(true)
  })

  it('super_admin / department_manager are treated as full admins', () => {
    expect(soundoffHistoryScope(['super_admin', 'admin']).scopeToAssigned).toBe(false)
    expect(soundoffHistoryScope(['department_manager', 'admin']).scopeToAssigned).toBe(false)
  })

  it('handles null / empty roles safely', () => {
    expect(soundoffHistoryScope(null)).toMatchObject({ canSeeAll: false, scopeToAssigned: false })
    expect(soundoffHistoryScope([])).toMatchObject({ canSeeAll: false, scopeToAssigned: false })
  })
})
