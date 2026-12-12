import { describe, it, expect } from 'vitest'
import {
  ACCESSIBILITY_CYCLE_DAYS, NUDGE_KIND, DIGEST_KIND,
  isOverdue, daysOverdue, canNudge, NUDGE_THROTTLE_HOURS, partitionNudges,
  groupByDetachment, digestCopy, latestByRecipient, neverSubmittedHint,
} from './overdue'

const DAY = 24 * 60 * 60 * 1000
const NOW = Date.parse('2026-07-14T04:00:00Z')
const iso = (daysAgo: number) => new Date(NOW - daysAgo * DAY).toISOString()

describe('constants', () => {
  it('pins the cycle and kinds the UI copy promises', () => {
    expect(ACCESSIBILITY_CYCLE_DAYS).toBe(15)
    expect(NUDGE_KIND).toBe('accessibility_overdue_nudge')
    expect(DIGEST_KIND).toBe('accessibility.overdue_digest')
  })
})

describe('isOverdue', () => {
  it('null / never submitted is overdue', () => {
    expect(isOverdue(null, NOW)).toBe(true)
  })
  it('submitted within 15 days is NOT overdue', () => {
    expect(isOverdue(iso(14), NOW)).toBe(false)
    expect(isOverdue(iso(15), NOW)).toBe(false) // boundary: exactly 15d = not yet (matches middleware `>` semantics)
  })
  it('older than 15 days IS overdue', () => {
    expect(isOverdue(iso(16), NOW)).toBe(true)
  })
  it('unparseable date counts as overdue (defensive, matches middleware)', () => {
    expect(isOverdue('garbage', NOW)).toBe(true)
  })
})

describe('daysOverdue', () => {
  it('never submitted → null', () => {
    expect(daysOverdue(null, NOW)).toBe(null)
  })
  it('not yet overdue → null', () => {
    expect(daysOverdue(iso(10), NOW)).toBe(null)
  })
  it('16 days ago → 1 day overdue; 20 days ago → 5', () => {
    expect(daysOverdue(iso(16), NOW)).toBe(1)
    expect(daysOverdue(iso(20), NOW)).toBe(5)
  })
})

describe('canNudge (24h throttle)', () => {
  const now = '2026-07-14T10:00:00.000Z'
  it('allows when never nudged', () => {
    expect(canNudge(null, now)).toBe(true)
  })
  it('blocks within 24h', () => {
    expect(canNudge('2026-07-13T11:00:00.000Z', now)).toBe(false) // 23h ago
  })
  it('allows at/after 24h', () => {
    expect(canNudge('2026-07-13T10:00:00.000Z', now)).toBe(true) // exactly 24h
  })
  it('allows on unparseable last-nudged', () => {
    expect(canNudge('not-a-date', now)).toBe(true)
  })
  it('pins the window to 24 hours', () => {
    expect(NUDGE_THROTTLE_HOURS).toBe(24)
  })
})

describe('partitionNudges (throttle-only, mandatory kind)', () => {
  const nowMs = Date.parse('2026-07-14T10:00:00.000Z')
  const base = { userId: 'u1', label: 'Guard One' }
  it('skips a user nudged 3h ago', () => {
    const { send, skipped } = partitionNudges(
      [{ ...base, lastNudgedIso: '2026-07-14T07:00:00.000Z' }], nowMs,
    )
    expect(send).toHaveLength(0)
    expect(skipped[0].reason).toMatch(/nudged/i)
  })
  it('sends a user nudged 2 days ago', () => {
    const { send } = partitionNudges(
      [{ ...base, lastNudgedIso: '2026-07-12T10:00:00.000Z' }], nowMs,
    )
    expect(send).toHaveLength(1)
  })
  it('sends a user never nudged', () => {
    const { send, skipped } = partitionNudges(
      [{ ...base, lastNudgedIso: null }], nowMs,
    )
    expect(send).toHaveLength(1)
    expect(skipped).toHaveLength(0)
  })
  it('carries userId + label into skipped entries for the result dialog', () => {
    const { skipped } = partitionNudges(
      [{ userId: 'u9', label: 'X', lastNudgedIso: '2026-07-14T09:00:00.000Z' }], nowMs,
    )
    expect(skipped[0]).toMatchObject({ id: 'u9', label: 'X' })
  })
})

describe('groupByDetachment', () => {
  it('groups by detachmentId and drops null detachments', () => {
    const g = groupByDetachment([
      { detachmentId: 'd1', guardName: 'A' },
      { detachmentId: 'd1', guardName: 'B' },
      { detachmentId: null, guardName: 'C' },
      { detachmentId: 'd2', guardName: 'D' },
    ])
    expect([...g.keys()].sort()).toEqual(['d1', 'd2'])
    expect(g.get('d1')!.map((x) => x.guardName)).toEqual(['A', 'B'])
  })
})

describe('digestCopy', () => {
  it('singular', () => {
    const c = digestCopy(['Dela Cruz, Juan'])
    expect(c.title).toBe('1 guard overdue on accessibility report')
    expect(c.body).toContain('Dela Cruz, Juan')
  })
  it('plural lists names', () => {
    const c = digestCopy(['A', 'B', 'C'])
    expect(c.title).toBe('3 guards overdue on accessibility reports')
    expect(c.body).toContain('A, B, C')
  })
  it('caps the body at 10 names with +N more', () => {
    const names = Array.from({ length: 13 }, (_, i) => `G${i + 1}`)
    const c = digestCopy(names)
    expect(c.body).toContain('G10')
    expect(c.body).not.toContain('G11')
    expect(c.body).toContain('+3 more')
  })
})

describe('latestByRecipient', () => {
  it('keeps the max created_at per recipient', () => {
    const m = latestByRecipient([
      { recipient_id: 'u1', created_at: iso(5) },
      { recipient_id: 'u1', created_at: iso(1) },
      { recipient_id: 'u2', created_at: iso(2) },
    ])
    expect(m.get('u1')).toBe(iso(1))
    expect(m.get('u2')).toBe(iso(2))
  })
})

// Failure caught: staff could not tell a guard who never got in (help them sign in) from one who got in and never filed (remind them): #2457.
// R1-B4 (#2601): a recorded lastSeenAt was ignored when the sign-in was null, and a failed sign-in read was worded as "never signed in".
// The cutoff is the day the login gate shipped (2026-04-27, Manila = 2026-04-26T16:00Z).
describe('neverSubmittedHint', () => {
  const r = (lastSignInAt: string | null, lastSeenAt: string | null, lastSignInUnknown = false) => ({ lastSignInAt, lastSeenAt, lastSignInUnknown })
  const BEFORE = '2026-04-26T15:59:00Z' // 23:59 Manila on Apr 26: the day before the gate
  const AFTER = '2026-04-26T16:00:00Z' // 00:00 Manila on Apr 27
  it('no sign-in on or after the gate day: "Hasn\'t logged in since the form started"', () => {
    expect(neverSubmittedHint(r(null, null))).toBe("Hasn't logged in since the form started")
    expect(neverSubmittedHint(r(BEFORE, BEFORE))).toBe("Hasn't logged in since the form started")
  })
  it('a sign-in or an app visit on or after the gate day: "Logged in, didn\'t finish the form"', () => {
    expect(neverSubmittedHint(r(AFTER, null))).toBe("Logged in, didn't finish the form")
    expect(neverSubmittedHint(r(null, iso(1)))).toBe("Logged in, didn't finish the form") // the heartbeat wins over a null sign-in
    expect(neverSubmittedHint(r(null, iso(1), true))).toBe("Logged in, didn't finish the form")
  })
  it('a sign-in that could not be read, with no visit on record: "Sign-in unknown"', () => {
    expect(neverSubmittedHint(r(null, null, true))).toBe('Sign-in unknown')
    expect(neverSubmittedHint(r(null, BEFORE, true))).toBe('Sign-in unknown')
  })
})
