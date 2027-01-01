// lib/account-links/multi-login.test.ts
import { describe, it, expect } from 'vitest'
import {
  linkedAccountIds,
  groupMultiLoginEmployees,
  countMultiLoginEmployees,
  diffLinkSets,
  suggestLoginToKeep,
  replacedLoginCheck,
  type EmployeeLinks,
  type ResolvedAccount,
} from './multi-login'

const emp = (over: Partial<EmployeeLinks>): EmployeeLinks => ({
  id: 'e1', user_id: null, linked_user_ids: [], guard_code: 'G1', full_name: 'Doe, John', ...over,
})

describe('linkedAccountIds', () => {
  it('returns primary + de-duped aliases, primary excluded from aliases', () => {
    expect(linkedAccountIds(emp({ user_id: 'a', linked_user_ids: ['b', 'b', 'a', 'c'] })))
      .toEqual({ primary: 'a', aliases: ['b', 'c'] })
  })
  it('handles null primary and null alias array', () => {
    expect(linkedAccountIds(emp({ user_id: null, linked_user_ids: null })))
      .toEqual({ primary: null, aliases: [] })
  })
})

describe('countMultiLoginEmployees', () => {
  it('counts employees whose linked accounts resolve to >=2 real profiles', () => {
    const employees = [
      emp({ id: 'e1', user_id: 'a', linked_user_ids: ['b'] }),   // 2 real -> counts
      emp({ id: 'e2', user_id: 'c', linked_user_ids: [] }),      // 1 -> no
      emp({ id: 'e3', user_id: 'd', linked_user_ids: ['gone'] }),// 'gone' not real -> 1 -> no
      emp({ id: 'e4', user_id: null, linked_user_ids: ['x', 'y'] }), // 2 real -> counts
    ]
    const real = new Set(['a', 'b', 'c', 'd', 'x', 'y'])
    expect(countMultiLoginEmployees(employees, real)).toBe(2)
  })
})

describe('groupMultiLoginEmployees', () => {
  it('groups >=2-login employees, primary first, aliases by lastActivity desc, drops unresolved', () => {
    const employees = [
      emp({ id: 'e1', user_id: 'a', linked_user_ids: ['b', 'c', 'gone'], guard_code: 'G1', full_name: 'Doe, John' }),
      emp({ id: 'e2', user_id: 'solo', linked_user_ids: [] }), // 1 -> excluded
    ]
    const meta: Record<string, { email: string | null; fullName: string | null; lastActivity: string | null; lastSeen: string | null }> = {
      a: { email: 'a@x.com', fullName: 'A', lastActivity: '2026-06-01T00:00:00Z', lastSeen: null },
      b: { email: 'b@x.com', fullName: 'B', lastActivity: '2026-06-10T00:00:00Z', lastSeen: null },
      c: { email: 'c@x.com', fullName: 'C', lastActivity: '2026-06-15T00:00:00Z', lastSeen: null },
      // 'gone' intentionally absent -> unresolved, dropped
      solo: { email: 's@x.com', fullName: 'S', lastActivity: null, lastSeen: null },
    }
    const groups = groupMultiLoginEmployees(employees, (id) => meta[id] ?? null)
    expect(groups).toHaveLength(1)
    const g = groups[0]
    expect(g.employeeId).toBe('e1')
    expect(g.guardCode).toBe('G1')
    expect(g.accounts.map((x) => x.id)).toEqual(['a', 'c', 'b']) // primary a, then aliases by recency c>b
    expect(g.accounts[0].isPrimary).toBe(true)
    expect(g.accounts[1].isPrimary).toBe(false)
    expect(g.accounts.map((x) => x.email)).toEqual(['a@x.com', 'c@x.com', 'b@x.com'])
  })
})

describe('diffLinkSets', () => {
  it('reports added, removed, and primary change', () => {
    expect(diffLinkSets(
      { primary: 'a', aliases: ['b'] },
      { primary: 'b', aliases: ['a', 'c'] },
    )).toEqual({ added: ['c'], removed: [], primaryChanged: true })
  })
  it('reports a pure unlink', () => {
    expect(diffLinkSets(
      { primary: 'a', aliases: ['b'] },
      { primary: 'a', aliases: [] },
    )).toEqual({ added: [], removed: ['b'], primaryChanged: false })
  })
})

// Catches the login the guard actually uses being suggested for removal.
describe('suggestLoginToKeep', () => {
  const NOW = Date.parse('2026-06-30T00:00:00Z')
  const daysAgo = (d: number) => new Date(NOW - d * 86_400_000).toISOString()
  const acc = (id: string, isPrimary: boolean, lastActivity: string | null, lastSeen: string | null = null): ResolvedAccount =>
    ({ id, isPrimary, email: id + '@x.com', fullName: null, lastActivity, lastSeen })

  it('keeps the most recently active login, even when it is not the primary', () => {
    const r = suggestLoginToKeep([acc('p', true, daysAgo(40)), acc('a', false, daysAgo(2))], NOW)
    expect(r).toEqual({ keepId: 'a', unusedIds: [] }) // p used 40d ago: still in use, unmarked
  })

  it('marks never-used and 90+ day logins, leaves a recently used non-keeper alone', () => {
    const r = suggestLoginToKeep([
      acc('p', true, daysAgo(1)),
      acc('recent', false, daysAgo(30)),
      acc('old', false, daysAgo(120)),
      acc('never', false, null),
    ], NOW)
    expect(r).toEqual({ keepId: 'p', unusedIds: ['old', 'never'] })
  })

  it('falls back to last seen when there is no recorded action', () => {
    const r = suggestLoginToKeep([acc('p', true, null), acc('a', false, null, daysAgo(3))], NOW)
    expect(r).toEqual({ keepId: 'a', unusedIds: ['p'] }) // the never-used primary is the one to remove
  })

  it('keeps the primary on a tie or when nobody was ever active', () => {
    expect(suggestLoginToKeep([acc('a', false, daysAgo(5)), acc('p', true, daysAgo(5))], NOW).keepId).toBe('p')
    expect(suggestLoginToKeep([acc('a', false, daysAgo(5)), acc('b', false, daysAgo(5)), acc('p', true, null)], NOW).keepId).toBe('p')
    expect(suggestLoginToKeep([acc('a', false, null), acc('p', true, null)], NOW)).toEqual({ keepId: 'p', unusedIds: ['a'] })
  })

  // R1-B1: a recent app visit is use even when the last recorded action is old.
  it('does not mark a login unused when it was opened recently, even if its last action is 120 days old', () => {
    const r = suggestLoginToKeep([acc('p', true, daysAgo(1)), acc('a', false, daysAgo(120), daysAgo(2))], NOW)
    expect(r).toEqual({ keepId: 'p', unusedIds: [] })
  })

  // R1-B2: a deactivated / pending login cannot be the one to keep, and nothing is advised for removal without a usable keeper.
  it('keeps an active login over a more recently used deactivated one, and gives no removal advice when none is active', () => {
    const inactive = { ...acc('p', true, daysAgo(3)), accountStatus: 'inactive' }
    const active = { ...acc('a', false, daysAgo(100)), accountStatus: 'active' }
    expect(suggestLoginToKeep([inactive, active], NOW).keepId).toBe('a')
    const pending = { ...acc('b', false, daysAgo(200)), accountStatus: 'pending' }
    expect(suggestLoginToKeep([inactive, pending], NOW).unusedIds).toEqual([])
  })

  // Failure caught: a login the admin replaced at a link flagged "Remove?", so removing it also removes the way to undo the replacement.
  it('never flags a replaced login as unused', () => {
    const replaced = { ...acc('old', false, daysAgo(200)), accountStatus: 'inactive', replaced: true }
    expect(suggestLoginToKeep([acc('p', true, daysAgo(1)), replaced, acc('stale', false, null)], NOW)).toEqual({ keepId: 'p', unusedIds: ['stale'] })
  })

  // R2-B1: with no active login there is no keeper to recommend (no green Keep on a deactivated login).
  it('recommends no login to keep when none is active', () => {
    const inactive = { ...acc('p', true, daysAgo(3)), accountStatus: 'inactive' }
    const pending = { ...acc('b', false, daysAgo(200)), accountStatus: 'pending' }
    expect(suggestLoginToKeep([inactive, pending], NOW)).toEqual({ keepId: null, unusedIds: [] })
  })
})

describe('replacedLoginCheck', () => {
  const NOW = Date.parse('2026-06-30T00:00:00Z')
  const logins: ResolvedAccount[] = ([
    ['new', 'active', new Date(NOW).toISOString()],
    ['off', 'inactive', null],
    ['stale', 'active', null],
  ] as const).map(([id, accountStatus, lastActivity]) => ({ id, accountStatus, lastActivity, lastSeen: null, isPrimary: id === 'new', email: null, fullName: null }))
  const unused = (markers: Parameters<typeof replacedLoginCheck>[0]) => {
    const isReplaced = replacedLoginCheck(markers)
    return suggestLoginToKeep(logins.map((a) => ({ ...a, replaced: isReplaced('e1', a.id, a.accountStatus) })), NOW).unusedIds
  }

  // Failure caught: one failed marker read flags a login that was turned off on purpose "Remove?" (and lists it as back but still off).
  it('unreadable markers: a login that is off is left alone, an unused active one is still flagged', () => {
    expect(unused(null)).toEqual(['stale'])
  })

  // Failure caught: a marker for one employee or login silencing another's, so a really unused login is never flagged.
  it('readable markers: only the marked pair is left alone', () => {
    expect(unused([{ employee_id: 'e1', account_id: 'off' }])).toEqual(['stale'])
    expect(unused([{ employee_id: 'e2', account_id: 'off' }, { employee_id: 'e1', account_id: 'other' }])).toEqual(['off', 'stale'])
    expect(unused([])).toEqual(['off', 'stale'])
  })
})
