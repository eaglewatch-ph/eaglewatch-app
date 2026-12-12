import { describe, it, expect } from 'vitest'
import { computeOptionListPerms, optionListSections } from './perms-core'

describe('option-list permission computation', () => {
  it('lists each section once (city: three sections shared by add and manage)', () => {
    expect(optionListSections('city').sort()).toEqual(['clients', 'deployment', 'human-resources'])
    expect(optionListSections('offense')).toEqual(['human-resources'])
  })
  it('ADD needs ANY add-section, MANAGE needs ALL manage-sections', () => {
    const only = (...s: string[]) => (x: string) => s.includes(x)
    expect(computeOptionListPerms('city', only('clients'))).toEqual({ canAdd: true, canManage: false })
    expect(computeOptionListPerms('city', only('clients', 'human-resources', 'deployment'))).toEqual({ canAdd: true, canManage: true })
    expect(computeOptionListPerms('city', only())).toEqual({ canAdd: false, canManage: false })
    expect(computeOptionListPerms('religion', only('clients'))).toEqual({ canAdd: false, canManage: false })
    expect(computeOptionListPerms('religion', only('human-resources'))).toEqual({ canAdd: true, canManage: true })
  })
})
