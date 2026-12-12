import { describe, it, expect } from 'vitest'
import { getRoleLabel, getRoleColor, hasRole, ROLES } from '@/lib/roles'
import type { UserRole } from '@/types/auth'

describe('ROLES constant', () => {
  it('contains all operational roles in order', () => {
    expect(ROLES).toEqual(['supervisor', 'sa', 'guard'])
  })
})

describe('getRoleLabel', () => {
  it('returns human-readable label for each role', () => {
    expect(getRoleLabel('admin')).toBe('Admin')
    expect(getRoleLabel('supervisor')).toBe('Supervisor')
    expect(getRoleLabel('sa')).toBe('Security Assistant')
    expect(getRoleLabel('guard')).toBe('Guard')
  })
})

describe('getRoleColor', () => {
  it('returns a Tailwind class string for each role', () => {
    expect(getRoleColor('admin')).toBe('bg-red-100 text-red-800')
    expect(getRoleColor('supervisor')).toBe('bg-blue-100 text-blue-800')
    expect(getRoleColor('sa')).toBe('bg-green-100 text-green-800')
    expect(getRoleColor('guard')).toBe('bg-gray-100 text-gray-800')
  })
})

describe('hasRole', () => {
  it('returns true when user has the role', () => {
    expect(hasRole(['admin', 'supervisor'], 'admin')).toBe(true)
  })

  it('returns false when user does not have the role', () => {
    expect(hasRole(['guard'], 'admin')).toBe(false)
  })

  it('returns false for empty roles array', () => {
    expect(hasRole([], 'admin')).toBe(false)
  })

  it('returns true when user has any of multiple required roles', () => {
    const roles: UserRole[] = ['supervisor']
    expect(hasRole(roles, ['supervisor', 'admin'])).toBe(true)
    expect(hasRole(roles, ['guard', 'admin'])).toBe(false)
  })
})
