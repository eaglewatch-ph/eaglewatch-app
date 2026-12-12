// lib/accessibility/group.test.ts
import { describe, it, expect } from 'vitest'
import {
  groupKeyFor, groupProfilesByGuard, pickRepresentative, groupMaxStamp, countGuardGroups,
  type GroupLink,
} from './group'

const LINKS = new Map<string, GroupLink>([
  ['acct-a1', { employeeId: 'emp-a', primaryUserId: 'acct-a1' }],
  ['acct-a2', { employeeId: 'emp-a', primaryUserId: 'acct-a1' }],
])

describe('groupKeyFor', () => {
  it('maps linked accounts to their employee id', () => {
    expect(groupKeyFor('acct-a1', LINKS)).toBe('emp-a')
    expect(groupKeyFor('acct-a2', LINKS)).toBe('emp-a')
  })

  it('falls back to a profile-scoped key for unlinked accounts', () => {
    expect(groupKeyFor('acct-solo', LINKS)).toBe('profile:acct-solo')
  })
})

describe('groupProfilesByGuard', () => {
  it('merges linked accounts into one group and keeps singletons separate', () => {
    const groups = groupProfilesByGuard(
      [{ id: 'acct-a2' }, { id: 'acct-solo' }, { id: 'acct-a1' }], LINKS,
    )
    expect(groups.size).toBe(2)
    expect(groups.get('emp-a')!.map((p) => p.id)).toEqual(['acct-a2', 'acct-a1'])
    expect(groups.get('profile:acct-solo')!.map((p) => p.id)).toEqual(['acct-solo'])
  })
})

describe('pickRepresentative', () => {
  it('prefers the primary user_id account when it is in the group', () => {
    const rep = pickRepresentative([{ id: 'acct-a2' }, { id: 'acct-a1' }], 'acct-a1')
    expect(rep.id).toBe('acct-a1')
  })

  it('falls back to the first member when the primary is absent or null', () => {
    expect(pickRepresentative([{ id: 'acct-a2' }], 'acct-a1').id).toBe('acct-a2')
    expect(pickRepresentative([{ id: 'acct-a2' }, { id: 'acct-a3' }], null).id).toBe('acct-a2')
  })
})

describe('groupMaxStamp', () => {
  it('returns the newest non-null stamp', () => {
    expect(groupMaxStamp([
      { last_accessibility_at: '2026-07-01T00:00:00.000Z' },
      { last_accessibility_at: null },
      { last_accessibility_at: '2026-07-15T00:00:00.000Z' },
    ])).toBe('2026-07-15T00:00:00.000Z')
  })

  it('returns null when no account ever filed', () => {
    expect(groupMaxStamp([{ last_accessibility_at: null }, { last_accessibility_at: null }])).toBeNull()
  })
})

describe('countGuardGroups', () => {
  it('counts linked accounts once and singletons individually', () => {
    expect(countGuardGroups(['acct-a1', 'acct-a2', 'acct-solo'], LINKS)).toBe(2)
  })
})
