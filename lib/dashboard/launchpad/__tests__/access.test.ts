import { describe, it, expect } from 'vitest'
import { filterByAccess } from '../access'
import type { LaunchpadItem, AdminAccess } from '../types'
import type { AdminClassification } from '@/lib/admin-rbac/sections'

const item = (key: string, requires: LaunchpadItem['requires']): LaunchpadItem => ({
  key,
  label: key,
  icon: '',
  href: '/x',
  borderClass: 'border-blue-500',
  kind: 'jump',
  requires,
})

const access = (overrides: Partial<AdminAccess> = {}): AdminAccess => ({
  roles: ['admin'],
  isSuperAdmin: false,
  classifications: [] as AdminClassification[],
  ...overrides,
})

describe('filterByAccess', () => {
  it('null requires → visible to any admin', () => {
    const items = [item('a', null)]
    expect(filterByAccess(items, access()).map(i => i.key)).toEqual(['a'])
  })

  it('"super_admin" requires → only super_admin sees it', () => {
    const items = [item('admin-rbac', 'super_admin')]
    expect(
      filterByAccess(items, access({ classifications: ['deployment'] })).length,
    ).toBe(0)
    expect(
      filterByAccess(items, access({ roles: ['super_admin'], isSuperAdmin: true })).length,
    ).toBe(1)
  })

  it('classification requires → admin with matching classification sees it', () => {
    const items = [item('deploy', 'deployment')]
    expect(
      filterByAccess(items, access({ classifications: ['deployment'] })).length,
    ).toBe(1)
    expect(
      filterByAccess(items, access({ classifications: ['accounting'] })).length,
    ).toBe(0)
  })

  it('super_admin sees all classification-gated items by permissive default', () => {
    const items = [item('deploy', 'deployment'), item('acct', 'accounting')]
    expect(
      filterByAccess(items, access({ roles: ['super_admin'], isSuperAdmin: true })).length,
    ).toBe(2)
  })

  it('an item with a section needs that section in viewableSections, even for a super admin', () => {
    const items = [{ ...item('map', null), section: 'reports-sa' }, item('plain', null)]
    expect(filterByAccess(items, access()).map(i => i.key)).toEqual(['plain'])
    expect(filterByAccess(items, access({ viewableSections: ['reports-sa'] })).map(i => i.key)).toEqual(['map', 'plain'])
    expect(
      filterByAccess(items, access({ roles: ['super_admin'], isSuperAdmin: true })).map(i => i.key),
    ).toEqual(['plain'])
    expect(filterByAccess(items, access({ viewableSections: ['reports-guard'] })).map(i => i.key)).toEqual(['plain'])
  })

  it('preserves item order from the input array', () => {
    const items = [item('a', null), item('b', null), item('c', null)]
    expect(filterByAccess(items, access()).map(i => i.key)).toEqual(['a', 'b', 'c'])
  })
})
