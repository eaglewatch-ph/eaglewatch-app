import { describe, it, expect } from 'vitest'
import {
  parseInspectionSharingSettings, canRoleShare,
  INSPECTION_SHARING_ENABLED_KEY, INSPECTION_SHARING_MIN_ROLE_KEY,
} from './sharing-settings'

describe('parseInspectionSharingSettings', () => {
  it('defaults to enabled + sa when rows are absent', () => {
    expect(parseInspectionSharingSettings({})).toEqual({ enabled: true, minRole: 'sa' })
  })
  it('only an explicit "false" disables', () => {
    expect(parseInspectionSharingSettings({ [INSPECTION_SHARING_ENABLED_KEY]: 'false' }).enabled).toBe(false)
    expect(parseInspectionSharingSettings({ [INSPECTION_SHARING_ENABLED_KEY]: 'true' }).enabled).toBe(true)
    expect(parseInspectionSharingSettings({ [INSPECTION_SHARING_ENABLED_KEY]: 'anything' }).enabled).toBe(true)
  })
  it('min role admin only when value is exactly "admin"', () => {
    expect(parseInspectionSharingSettings({ [INSPECTION_SHARING_MIN_ROLE_KEY]: 'admin' }).minRole).toBe('admin')
    expect(parseInspectionSharingSettings({ [INSPECTION_SHARING_MIN_ROLE_KEY]: 'sa' }).minRole).toBe('sa')
  })
})

describe('canRoleShare', () => {
  it('sa min-role lets anyone share', () => {
    expect(canRoleShare({ enabled: true, minRole: 'sa' }, false)).toBe(true)
  })
  it('admin min-role requires admin', () => {
    expect(canRoleShare({ enabled: true, minRole: 'admin' }, false)).toBe(false)
    expect(canRoleShare({ enabled: true, minRole: 'admin' }, true)).toBe(true)
  })
})
