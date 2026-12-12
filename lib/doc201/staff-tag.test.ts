import { describe, expect, it } from 'vitest'
import { staffRoleColumnValue, staffTagLabel } from './staff-tag'

describe('staffTagLabel', () => {
  it('labels the non-guard types', () => {
    expect(staffTagLabel('supervisor')).toBe('Supervisor')
    expect(staffTagLabel('sa')).toBe('SA')
    expect(staffTagLabel('office')).toBe('Office')
  })
  it('gives guards and unknown values no tag', () => {
    expect(staffTagLabel('guard')).toBeNull()
    expect(staffTagLabel(null)).toBeNull()
    expect(staffTagLabel(undefined)).toBeNull()
    expect(staffTagLabel('')).toBeNull()
    expect(staffTagLabel('contractor')).toBeNull()
  })
})

describe('staffRoleColumnValue', () => {
  it('says Guard for guards and unknowns so the column filters cleanly', () => {
    expect(staffRoleColumnValue('guard')).toBe('Guard')
    expect(staffRoleColumnValue(null)).toBe('Guard')
  })
  it('uses the tag label otherwise', () => {
    expect(staffRoleColumnValue('supervisor')).toBe('Supervisor')
    expect(staffRoleColumnValue('sa')).toBe('SA')
  })
})
