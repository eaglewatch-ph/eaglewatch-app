import { describe, it, expect } from 'vitest'
import { isAdminAccount, splitAdminAccounts, linkedAccountAnchor } from './user-buckets'

// The Manage Users "Admin accounts" bucket is the admin TIER, not the injected 'admin' role bit:
// the profiles below carry no such bit.
describe('isAdminAccount', () => {
  it.each([[['department_manager']], [['super_admin']], [['admin']], [['department_manager', 'sa']]])(
    'is true for %j',
    (roles) => {
      expect(isAdminAccount(roles)).toBe(true)
    },
  )

  it.each([[['supervisor', 'sa']], [['guard']], [[]], [null], [undefined]])('is false for %j', (roles) => {
    expect(isAdminAccount(roles as string[] | null | undefined)).toBe(false)
  })
})

describe('splitAdminAccounts', () => {
  const row = (id: string, roles: string[]) => ({ id, profile: { roles } })

  it('puts DM-only and Super-only accounts in the admin bucket, preserving order', () => {
    const rows = [
      row('g', ['guard']),
      row('dm', ['department_manager']),
      row('sa', ['supervisor', 'sa']),
      row('su', ['super_admin']),
      row('ad', ['admin']),
    ]
    const { adminRows, nonAdmin } = splitAdminAccounts(rows)
    expect(adminRows.map((r) => r.id)).toEqual(['dm', 'su', 'ad'])
    expect(nonAdmin.map((r) => r.id)).toEqual(['g', 'sa'])
  })

  it('treats a row with no roles as non-admin', () => {
    const { adminRows, nonAdmin } = splitAdminAccounts([{ id: 'x', profile: { roles: null } }])
    expect(adminRows).toEqual([])
    expect(nonAdmin).toHaveLength(1)
  })
})

describe('linkedAccountAnchor agrees with the bucket', () => {
  it.each([[['department_manager']], [['super_admin']], [['admin']]])('%j deep-links to admin-accounts', (roles) => {
    expect(linkedAccountAnchor(roles)).toBe('admin-accounts')
  })

  it.each([[['supervisor', 'sa']], [['guard']], [[]]])('%j deep-links to linked-accounts', (roles) => {
    expect(linkedAccountAnchor(roles)).toBe('linked-accounts')
  })

  it('never disagrees with splitAdminAccounts', () => {
    const sets = [[], ['admin'], ['super_admin'], ['department_manager'], ['guard'], ['sa', 'department_manager']]
    for (const roles of sets) {
      const inAdminBucket = splitAdminAccounts([{ profile: { roles } }]).adminRows.length === 1
      expect({ roles, anchor: linkedAccountAnchor(roles) }).toEqual({
        roles, anchor: inAdminBucket ? 'admin-accounts' : 'linked-accounts',
      })
    }
  })
})
