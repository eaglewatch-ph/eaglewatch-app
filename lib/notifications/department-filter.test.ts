// lib/notifications/department-filter.test.ts
import { describe, it, expect } from 'vitest'
import { audienceMatchesDepartment } from './department-filter'
import type { AudienceTarget } from './registry-types'

const A = (t: AudienceTarget[]) => t

describe('audienceMatchesDepartment', () => {
  it('matches a class_admin target for the department', () => {
    expect(audienceMatchesDepartment(A([{ t: 'class_admin', c: 'deployment' }]), 'deployment')).toBe(true)
  })
  it('matches a class_manager target for the department', () => {
    expect(audienceMatchesDepartment(A([{ t: 'class_manager', c: 'deployment' }]), 'deployment')).toBe(true)
  })
  it('does NOT match a different department', () => {
    expect(audienceMatchesDepartment(A([{ t: 'class_admin', c: 'discipline' }]), 'deployment')).toBe(false)
  })
  it('always matches org-wide owner / department_manager_global targets', () => {
    expect(audienceMatchesDepartment(A([{ t: 'owner' }]), 'accounting')).toBe(true)
    expect(audienceMatchesDepartment(A([{ t: 'department_manager_global' }]), 'materials')).toBe(true)
  })
  it('always matches an all_admins target (reaches every department\'s admins)', () => {
    expect(audienceMatchesDepartment(A([{ t: 'all_admins' }]), 'deployment')).toBe(true)
    expect(audienceMatchesDepartment(A([{ t: 'all_admins' }]), 'accounting')).toBe(true)
  })
  it('does not match an empty audience or unrelated contextual targets', () => {
    expect(audienceMatchesDepartment(A([]), 'deployment')).toBe(false)
    expect(audienceMatchesDepartment(A([{ t: 'detachment_supervisor' }]), 'deployment')).toBe(false)
  })
})
