import { describe, it, expect } from 'vitest'
import { formatGroupLabel, formatGroupPill, formatDmcGroupNo, auditGroupLabel, UNGROUPED_LABEL, GROUP_NAME_MAX } from '../label'

describe('store-group labels', () => {
  it('header label carries the name when there is one', () => {
    expect(formatGroupLabel(22, 'Iloilo')).toBe('Group 22 · Iloilo')
    expect(formatGroupLabel(22, null)).toBe('Group 22')
    expect(formatGroupLabel(22, '   ')).toBe('Group 22')
    expect(formatGroupLabel(22, '  Iloilo  ')).toBe('Group 22 · Iloilo')
  })
  it('pill is compact', () => {
    expect(formatGroupPill(22, 'Iloilo')).toBe('22 · Iloilo')
    expect(formatGroupPill(3)).toBe('3')
  })
  it('DMC "Group No." value', () => {
    expect(formatDmcGroupNo(22, 'Iloilo')).toBe('22 (Iloilo)')
    expect(formatDmcGroupNo(22, null)).toBe('22')
    expect(formatDmcGroupNo(null, 'Iloilo')).toBe('')
  })
  it('audit label (before → after) says Ungrouped for no group', () => {
    expect(auditGroupLabel(22, 'Iloilo')).toBe('Group 22 · Iloilo')
    expect(auditGroupLabel(null, null)).toBe('Ungrouped')
  })
  it('constants', () => {
    expect(UNGROUPED_LABEL).toBe('Ungrouped')
    expect(GROUP_NAME_MAX).toBe(40)
  })
})
