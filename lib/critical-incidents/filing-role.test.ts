import { describe, it, expect } from 'vitest'
import { canFileCi } from './filing-role'

describe('canFileCi', () => {
  it.each([
    [['sa', 'supervisor'], true],          // a real SA profile
    [['admin'], true],
    [['super_admin'], true],
    [['department_manager'], true],
    [['supervisor'], false],               // read-only (D15b)
    [['guard'], false],
    [[], false],
  ])('%j → %s', (roles, ok) => expect(canFileCi(roles)).toBe(ok))
  it('null/undefined → false', () => {
    expect(canFileCi(null)).toBe(false)
    expect(canFileCi(undefined)).toBe(false)
  })
})
