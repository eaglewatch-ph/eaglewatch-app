import { describe, it, expect } from 'vitest'
import { parseUirSharingSettings, canRoleShare } from './sharing-settings'

describe('parseUirSharingSettings', () => {
  it('defaults to enabled + sa when rows missing', () => {
    expect(parseUirSharingSettings({})).toEqual({ enabled: true, minRole: 'sa' })
  })
  it('only an explicit false disables', () => {
    expect(parseUirSharingSettings({ 'uir.public_sharing_enabled': 'false' }).enabled).toBe(false)
    expect(parseUirSharingSettings({ 'uir.public_sharing_enabled': 'true' }).enabled).toBe(true)
    expect(parseUirSharingSettings({ 'uir.public_sharing_enabled': '' }).enabled).toBe(true)
  })
  it('reads admin min-role', () => {
    expect(parseUirSharingSettings({ 'uir.public_sharing_min_role': 'admin' }).minRole).toBe('admin')
    expect(parseUirSharingSettings({ 'uir.public_sharing_min_role': 'sa' }).minRole).toBe('sa')
    expect(parseUirSharingSettings({ 'uir.public_sharing_min_role': 'garbage' }).minRole).toBe('sa')
  })
})

describe('canRoleShare', () => {
  it('sa min-role lets anyone gated share', () => {
    expect(canRoleShare({ enabled: true, minRole: 'sa' }, false)).toBe(true)
    expect(canRoleShare({ enabled: true, minRole: 'sa' }, true)).toBe(true)
  })
  it('admin min-role blocks non-admins', () => {
    expect(canRoleShare({ enabled: true, minRole: 'admin' }, false)).toBe(false)
    expect(canRoleShare({ enabled: true, minRole: 'admin' }, true)).toBe(true)
  })
})
