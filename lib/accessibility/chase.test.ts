import { describe, it, expect } from 'vitest'
import {
  classifyGuards, summariseByDetachment, chaseReasonText, NO_DETACHMENT_KEY, NO_DETACHMENT_LABEL,
  splitOverdueForChase, filterOverdueRowsToGuards,
  type ChaseAccount, type ChaseEmployee, type ChaseGuard,
} from './chase'
import { daysOverdue, isOverdue } from './overdue'
import { groupMaxStamp, groupProfilesByGuard } from './group'
import type { OverdueRow } from './loader'

const NOW = Date.parse('2026-11-24T04:00:00Z')
const DAY = 24 * 60 * 60 * 1000
const ago = (days: number) => new Date(NOW - days * DAY).toISOString()

const emp = (over: Partial<ChaseEmployee> = {}): ChaseEmployee => ({
  id: 'e1', fullName: 'Dela Cruz, Juan', guardCode: '12345', userId: null, linkedUserIds: [],
  detachmentId: 'd1', detachmentName: 'Alpha Site', ...over,
})
const acct = (id: string, over: Partial<ChaseAccount> = {}): [string, ChaseAccount] =>
  [id, { id, isAdmin: false, lastAccessibilityAt: null, ...over }]

describe('classifyGuards', () => {
  it('no linked account -> no_account / no_login', () => {
    const [g] = classifyGuards([emp()], new Map(), NOW, new Map())
    expect(g).toMatchObject({ bucket: 'no_account', reason: 'no_login', accountIds: [] })
  })

  it('linked accounts that are all inactive -> no_account / account_inactive', () => {
    const [g] = classifyGuards([emp({ userId: 'u1', linkedUserIds: ['u2'] })], new Map(), NOW, new Map())
    expect(g).toMatchObject({ bucket: 'no_account', reason: 'account_inactive', accountIds: [] })
  })

  it('newest stamp comes from active accounts only (a deactivated login that confirmed yesterday does not hide a never-confirmed active one)', () => {
    // u-old is deactivated, so it is absent from the active map.
    const active = new Map([acct('u-new')])
    const [g] = classifyGuards([emp({ userId: 'u-old', linkedUserIds: ['u-new'] })], active, NOW, new Map())
    expect(g).toMatchObject({ bucket: 'never', accountIds: ['u-new'], lastConfirmedAt: null })
  })

  it('a guard whose active account is an admin is exempt (not returned)', () => {
    const active = new Map([acct('u1', { isAdmin: true })])
    expect(classifyGuards([emp({ userId: 'u1' })], active, NOW, new Map())).toEqual([])
  })

  // Failure caught: an admin login on the same guard hid its live non-admin sibling from the table while loadOverdueRows still listed it (relabelled "unlinked").
  it('a guard with an admin login AND a non-admin one is classified on the non-admin account', () => {
    const active = new Map([acct('u-admin', { isAdmin: true }), acct('u-guard')])
    const [g] = classifyGuards([emp({ userId: 'u-admin', linkedUserIds: ['u-guard'] })], active, NOW, new Map())
    expect(g).toMatchObject({ bucket: 'never', accountIds: ['u-guard'] })
  })

  // Failure caught: linked_user_ids is not unique across employees, so one shared login counted two guards in the table but showed one row in By guard.
  it('a login shared by two employees belongs to the first only; the other has no login of their own', () => {
    const active = new Map([acct('u-shared')])
    const out = classifyGuards([emp({ id: 'e1', userId: 'u-shared' }), emp({ id: 'e2', linkedUserIds: ['u-shared'] })], active, NOW, new Map())
    expect(out.map((g) => [g.employeeId, g.bucket, g.reason])).toEqual([['e1', 'never', null], ['e2', 'no_account', 'no_login']])
    expect(out.filter((g) => g.bucket === 'never')).toHaveLength(1)
  })

  // Failure caught: the table gave S to A (first by id, single-account) while the By guard list groups S under B, so B was counted Never/Expired
  // in the table but its group [B's login, S] was up to date and By guard showed no row for B.
  it('single-account owner first: A owns S alone, B lists S as sibling -> table and By guard agree on B', () => {
    const active = new Map([acct('S', { lastAccessibilityAt: ago(1) }), acct('Bx')])
    const links = new Map([['S', { employeeId: 'B', primaryUserId: 'Bx' }], ['Bx', { employeeId: 'B', primaryUserId: 'Bx' }]])
    const out = classifyGuards([emp({ id: 'A', userId: 'S' }), emp({ id: 'B', userId: 'Bx', linkedUserIds: ['S'] })], active, NOW, links)
    expect(out.map((g) => [g.employeeId, g.bucket, g.reason])).toEqual([['A', 'no_account', 'no_login']])
    // The By guard list groups [Bx, S] under B and judges it on S's stamp: up to date, so B has neither a table row nor a list row.
    const groups = Array.from(groupProfilesByGuard(
      [{ id: 'Bx', last_accessibility_at: null }, { id: 'S', last_accessibility_at: ago(1) }], links).values())
    expect(groups).toHaveLength(1)
    expect(isOverdue(groupMaxStamp(groups[0]), NOW)).toBe(false)
  })

  // Failure caught: links covers resigned/placeholder employees, so an active guard whose login a resigned employee still lists read as "No account yet".
  it('a login linked on a non-roster (resigned) employee is still owned by the active roster guard listing it', () => {
    const active = new Map([acct('S', { lastAccessibilityAt: ago(1) })])
    const links = new Map([['S', { employeeId: 'X', primaryUserId: 'X1' }], ['X1', { employeeId: 'X', primaryUserId: 'X1' }]])
    expect(classifyGuards([emp({ id: 'A', userId: 'S' })], active, NOW, links)).toEqual([])
    const never = new Map([acct('S')])
    expect(classifyGuards([emp({ id: 'A', userId: 'S' })], never, NOW, links)[0]).toMatchObject({ employeeId: 'A', bucket: 'never', accountIds: ['S'] })
  })

  it('a multi-account guard is counted once, expired on the newest active stamp', () => {
    const stamp = ago(20)
    const active = new Map([acct('u1', { lastAccessibilityAt: ago(60) }), acct('u2', { lastAccessibilityAt: stamp })])
    const out = classifyGuards([emp({ userId: 'u1', linkedUserIds: ['u2'] })], active, NOW, new Map())
    expect(out).toHaveLength(1)
    expect(out[0]).toMatchObject({ bucket: 'expired', lastConfirmedAt: stamp, accountIds: ['u1', 'u2'] })
    expect(out[0].daysOverdue).toBe(daysOverdue(stamp, NOW))
  })

  it('an up-to-date guard is not listed', () => {
    const active = new Map([acct('u1', { lastAccessibilityAt: ago(3) })])
    expect(classifyGuards([emp({ userId: 'u1' })], active, NOW, new Map())).toEqual([])
  })
})

describe('summariseByDetachment', () => {
  const g = (id: string, detachmentId: string | null, detachmentName: string | null, bucket: ChaseGuard['bucket']): ChaseGuard => ({
    employeeId: id, guardName: id, guardCode: null, detachmentId, detachmentName, bucket,
    reason: bucket === 'no_account' ? 'no_login' : null, accountIds: [], lastConfirmedAt: null, daysOverdue: null,
  })

  it('ranks total desc, name asc, groups a null detachment under key none / "No detachment" (last among equal totals)', () => {
    const guards = [
      { ...g('a1', 'dB', 'bravo', 'never'), batchNumber: 7 },
      g('c1', 'dC', 'Charlie', 'expired'),
      g('n1', null, null, 'no_account'),
      g('a2', 'dA', 'Alpha', 'no_account'),
      g('a3', 'dA', 'Alpha', 'never'),
      g('a4', 'dA', 'Alpha', 'expired'),
    ]
    expect(summariseByDetachment(guards)).toEqual([
      { key: 'dA', detachmentId: 'dA', detachmentName: 'Alpha', batchNumber: null, noAccount: 1, never: 1, expired: 1, total: 3 },
      { key: 'dB', detachmentId: 'dB', detachmentName: 'bravo', batchNumber: 7, noAccount: 0, never: 1, expired: 0, total: 1 },
      { key: 'dC', detachmentId: 'dC', detachmentName: 'Charlie', batchNumber: null, noAccount: 0, never: 0, expired: 1, total: 1 },
      { key: NO_DETACHMENT_KEY, detachmentId: null, detachmentName: NO_DETACHMENT_LABEL, batchNumber: null, noAccount: 1, never: 0, expired: 0, total: 1 },
    ])
    expect(NO_DETACHMENT_KEY).toBe('none')
    expect(NO_DETACHMENT_LABEL).toBe('No detachment')
  })
})

describe('chaseReasonText', () => {
  const fmt = () => 'Nov 3, 2026'
  const base: ChaseGuard = {
    employeeId: 'e', guardName: null, guardCode: null, detachmentId: null, detachmentName: null,
    bucket: 'never', reason: null, accountIds: [], lastConfirmedAt: null, daysOverdue: null,
  }
  it('uses the exact chase copy', () => {
    expect(chaseReasonText({ ...base, bucket: 'no_account', reason: 'no_login' }, fmt)).toBe('No account yet: help them sign up')
    expect(chaseReasonText({ ...base, bucket: 'no_account', reason: 'account_inactive' }, fmt)).toBe('Account not active')
    expect(chaseReasonText(base, fmt)).toBe('Never submitted')
    expect(chaseReasonText({ ...base, bucket: 'expired', daysOverdue: 5, lastConfirmedAt: '2026-11-03T00:00:00Z' }, fmt))
      .toBe('Expired 5 days ago, last confirmed Nov 3, 2026')
  })
})

describe('splitOverdueForChase', () => {
  const guard = (employeeId: string, bucket: ChaseGuard['bucket'], accountIds: string[], detachmentId: string | null = 'd1'): ChaseGuard => ({
    employeeId, guardName: employeeId, guardCode: null, detachmentId, detachmentName: detachmentId ? 'Alpha' : null,
    bucket, reason: bucket === 'no_account' ? 'no_login' : null, accountIds, lastConfirmedAt: null, daysOverdue: null,
  })
  const row = (id: string, status: OverdueRow['status'], accountIds: string[], employeeId: string | null = null): OverdueRow => ({
    id, email: id + '@x.test', accountIds, accountEmails: [id + '@x.test'], guardName: id, guardCode: null,
    detachmentId: null, detachmentName: null, lastSubmittedAt: null, daysOverdue: null, lastNudgedAt: null, emailFailed: false, status, employeeId, lastSeenAt: null, lastSignInAt: null, lastSignInUnknown: false,
  })
  const chase = { guards: [guard('e-never', 'never', ['u-never']), guard('e-exp', 'expired', ['u-exp']), guard('e-none', 'no_account', []), guard('e-other', 'never', ['u-other'], 'd2')] }
  const rows = [row('u-never', 'never', ['u-never'], 'e-never'), row('u-exp', 'overdue', ['u-exp'], 'e-exp'), row('u-other', 'never', ['u-other'], 'e-other'), row('u-orphan', 'never', ['u-orphan'])]

  it('a no-account guard is never also a never/overdue row, and gets exactly one no_account row', () => {
    const out = splitOverdueForChase(rows, chase)
    expect(out.filter((r) => r.employeeId === 'e-none').map((r) => r.status)).toEqual(['no_account'])
    expect(out.filter((r) => r.status === 'no_account')).toEqual([expect.objectContaining({ id: 'emp:e-none', accountIds: [], email: '' })])
  })

  // Failure caught: both screen renders hard-coded "No account yet", so a guard with only deactivated logins read as "help them sign up".
  // Failure caught (#2554): the relabelled row kept every login of the old grouping, so Nudge on guard A's row also messaged a login another guard owns.
  it('#2554 a relabelled row nudges only the owning guard logins', () => {
    const owned = { guards: [guard('A', 'never', ['S'])] }
    const mixed = { ...row('X1', 'never', ['X1', 'S']), accountEmails: ['x1@x.test', 's@x.test'] }
    const [out] = splitOverdueForChase([mixed], owned)
    expect(out).toMatchObject({ employeeId: 'A', id: 'S', email: 's@x.test', accountIds: ['S'], accountEmails: ['s@x.test'] })
  })

  // Failure caught: the relabel only worked when the loader's grouping happened to agree with the classifier.
  it('carries the no-account reason onto the row so the screen can say "Account not active"', () => {
    const inactive = { guards: [{ ...guard('e-off', 'no_account', []), reason: 'account_inactive' as const }] }
    expect(splitOverdueForChase([], inactive)[0]).toMatchObject({ status: 'no_account', noAccountReason: 'account_inactive' })
    expect(splitOverdueForChase([], chase).find((r) => r.status === 'no_account')!.noAccountReason).toBe('no_login')
  })

  // Failure caught: loadOverdueRows looked the employee up on its own (first-wins), so a shared login S used as the representative showed A's
  // name and detachment in B's drill-down while A also had a No account row; and a resigned owner's identity leaked the same way.
  it("an account row takes its employee identity from the guard that owns the login, not from the loader's own lookup", () => {
    const owned = { ...guard('B', 'never', ['S'], 'dB'), guardName: 'Guard B', guardCode: '222' }
    const fromA = { ...row('S', 'never', ['Bx', 'S'], 'A'), guardName: 'Guard A', guardCode: '111', detachmentId: 'dA', detachmentName: 'Site A' }
    const [out] = splitOverdueForChase([fromA], { guards: [owned] })
    expect(out).toMatchObject({ status: 'never', employeeId: 'B', guardName: 'Guard B', guardCode: '222', detachmentId: 'dB' })
    // Resigned owner X returned by the loader's lookup, active guard A owns the login.
    const fromX = { ...row('S', 'never', ['X1', 'S'], 'X'), guardName: 'Guard X', detachmentId: 'dX' }
    const [fixed] = splitOverdueForChase([fromX], { guards: [{ ...guard('A', 'never', ['S'], 'dA'), guardName: 'Guard A' }] })
    expect(fixed).toMatchObject({ status: 'never', employeeId: 'A', guardName: 'Guard A', detachmentId: 'dA' })
  })

  it('an account row whose guard is off the active roster becomes unlinked', () => {
    const out = splitOverdueForChase(rows, chase)
    expect(out.find((r) => r.id === 'u-orphan')!.status).toBe('unlinked')
    expect(out.find((r) => r.id === 'u-never')!.status).toBe('never')
  })

  it("a detachment's By guard never+overdue counts equal its table never+expired (one source: the same chase guards)", () => {
    const d1 = chase.guards.filter((g) => g.detachmentId === 'd1')
    const [tableRow] = summariseByDetachment(d1)
    const listed = filterOverdueRowsToGuards(splitOverdueForChase(rows, chase), d1)
    expect(listed.filter((r) => r.status === 'never' || r.status === 'overdue')).toHaveLength(tableRow.never + tableRow.expired)
    expect(listed.filter((r) => r.status === 'no_account')).toHaveLength(tableRow.noAccount)
    expect(listed.some((r) => r.status === 'unlinked')).toBe(false)
  })
})
