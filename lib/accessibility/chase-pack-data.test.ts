import { describe, it, expect } from 'vitest'
import { buildChasePackData, parseChasePackParams } from './chase-pack-data'
import { classifyGuards, summariseByDetachment, type ChaseAccount, type ChaseEmployee } from './chase'
import { cycleEndsAt, daysOverdue, isOverdue } from './overdue'

const NOW = Date.parse('2026-11-24T04:00:00Z')
// Confirmed Oct 12, 2026: the cycle ran out Oct 27, 28 whole days before NOW.
const LAST = '2026-10-12T04:00:00Z'

const emp = (id: string, userId: string | null): ChaseEmployee => ({
  id, fullName: `Guard ${id}`, guardCode: id, userId, linkedUserIds: [], detachmentId: 'd1', detachmentName: 'Alpha',
})
const accounts = new Map<string, ChaseAccount>([
  ['u-exp', { id: 'u-exp', isAdmin: false, lastAccessibilityAt: LAST }],
  ['u-never', { id: 'u-never', isAdmin: false, lastAccessibilityAt: null }],
])
const guards = classifyGuards([emp('exp', 'u-exp'), emp('never', 'u-never'), emp('noacct', null)], accounts, NOW, new Map())
const pack = buildChasePackData({ guards, rows: summariseByDetachment(guards) }, { generatedOn: 'x', today: '2026-11-24', paper: 'LETTER' })
const byCode = (code: string) => pack.detachments[0].guards.find((g) => g.code === code)!

describe('chase pack Last confirmed / Expired columns', () => {
  // Catches: the Expired date printed as the last-confirmed day (or off by the cycle) while "N days ago" counts from the true cycle end.
  it('Expired is the day the 15-day cycle ran out, and agrees with daysOverdue and isOverdue', () => {
    const g = byCode('exp')
    expect(g).toMatchObject({ lastConfirmed: 'Oct 12, 2026', expiredOn: 'Oct 27, 2026', expiredAgo: '28 days ago', reason: 'Expired' })
    const ends = Date.parse(cycleEndsAt(LAST)!)
    expect(isOverdue(LAST, ends)).toBe(false)
    expect(isOverdue(LAST, ends + 1)).toBe(true)
    expect(daysOverdue(LAST, NOW)).toBe(Math.floor((NOW - ends) / 86_400_000))
  })

  // Catches: a guard whose cycle ran out earlier the same Manila day printing today's date beside "1 day ago" (daysOverdue clamps to 1).
  it('a cycle that ran out earlier today prints "today", not "1 day ago"', () => {
    // Confirmed 2026-11-09 01:00Z, so the cycle ended 2026-11-24 01:00Z (09:00 Manila); the pack is built at noon Manila the same day.
    const lastToday = '2026-11-09T01:00:00Z'
    const noon = Date.parse('2026-11-24T04:00:00Z')
    const todayGuards = classifyGuards([emp('exp', 'u-exp')], new Map([['u-exp', { id: 'u-exp', isAdmin: false, lastAccessibilityAt: lastToday }]]), noon, new Map())
    const p = buildChasePackData({ guards: todayGuards, rows: summariseByDetachment(todayGuards) }, { generatedOn: 'x', today: '2026-11-24', paper: 'LETTER' })
    expect(p.detachments[0].guards[0]).toMatchObject({ expiredOn: 'Nov 24, 2026', expiredAgo: 'today' })
  })

  // Failure caught: the pack printing the bare bucket name for a Never submitted guard instead of WHY (no login since the form started / logged in and did not finish).
  it('a Never submitted guard has no dates, only the reason from its sign-in state ("Sign-in unknown" without one), and so does a no-account guard', () => {
    expect(byCode('never')).toMatchObject({ lastConfirmed: '—', expiredOn: '—', expiredAgo: '', reason: 'Sign-in unknown' })
    expect(byCode('noacct')).toMatchObject({ lastConfirmed: '—', expiredOn: '—', expiredAgo: '', reason: 'No account yet: help them sign up' })
  })

  it('the Never submitted reason follows the sign-in state handed in, and the status reads "Never submitted"', () => {
    const withSignIns = (state: { lastSignInAt: string | null; lastSeenAt: string | null; lastSignInUnknown: boolean }) =>
      buildChasePackData({ guards, rows: summariseByDetachment(guards) }, {
        generatedOn: 'x', today: '2026-11-24', paper: 'LETTER', signIns: new Map([['never', state]]),
      }).detachments[0].guards.find((g) => g.code === 'never')!
    expect(withSignIns({ lastSignInAt: null, lastSeenAt: null, lastSignInUnknown: false }))
      .toMatchObject({ status: 'Never submitted', reason: "Hasn't logged in since the form started" })
    expect(withSignIns({ lastSignInAt: '2026-11-01T00:00:00Z', lastSeenAt: null, lastSignInUnknown: false }).reason)
      .toBe("Logged in, didn't finish the form")
  })
})

describe('chase pack follows the order staff picked (#2585)', () => {
  const D1 = '11111111-1111-4111-8111-111111111111'
  const D2 = '22222222-2222-4222-8222-222222222222'
  const at = (id: string, det: string | null, name: string): ChaseEmployee => ({
    id, fullName: `Guard ${id}`, guardCode: id, userId: null, linkedUserIds: [], detachmentId: det, detachmentName: name,
  })
  // D1 has two guards to chase, D2 one, none one: the table's rank order is D1 first.
  const g = classifyGuards([at('a', D1, 'Alpha'), at('b', D1, 'Alpha'), at('c', D2, 'Beta'), at('d', null, '')], new Map(), NOW, new Map())
  const chase = { guards: g, rows: summariseByDetachment(g) }

  // Catches: the link carries the picked order (Batch sort, ticks) but parsing re-groups it, e.g. `none` always moved to the end.
  it('the parsed keys keep the link order, `none` in place, duplicates dropped', () => {
    const p = parseChasePackParams(new URLSearchParams(`det=${D2},none,${D1},${D2}`))
    expect(p).toMatchObject({ ok: true, keys: [D2, 'none', D1] })
  })

  // Catches: the PDF and Excel going back to total-overdue order after staff picked detachments in another order.
  it('the pack lists the detachments in that order, not the table rank', () => {
    expect(buildChasePackData(chase, { generatedOn: 'x', today: '2026-11-24', paper: 'LETTER' }).detachments[0].name).toBe('Alpha')
    const p = buildChasePackData(chase, { generatedOn: 'x', today: '2026-11-24', paper: 'LETTER', order: [D2, 'none', D1] })
    expect(p.detachments.map((d) => d.guards.length)).toEqual([1, 1, 2])
    expect(p.detachments[0].name).toBe('Beta')
  })
})
