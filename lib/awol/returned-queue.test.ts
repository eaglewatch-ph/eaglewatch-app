// lib/awol/returned-queue.test.ts
import { describe, it, expect } from 'vitest'
import {
  latestSentNotice, needsFollowUp, returnedAgingDays, agingTone,
  awaitingOutcome, bounceCount, remailDesync, bounceHint, type QueueNotice,
} from './returned-queue'

const n = (over: Partial<QueueNotice>): QueueNotice => ({
  id: 'n1', sequence: 1, dateSent: '2026-06-01', deliveryStatus: 'returned',
  returnedResolution: null, returnedAt: '2026-06-20', ...over,
})

describe('latestSentNotice', () => {
  it('picks the highest sequence WITH a date_sent', () => {
    const rows = [n({ id: 'a', sequence: 1 }), n({ id: 'b', sequence: 2 }), n({ id: 'c', sequence: 3, dateSent: null })]
    expect(latestSentNotice(rows)?.id).toBe('b')
  })
  it('null when nothing sent', () => {
    expect(latestSentNotice([n({ dateSent: null })])).toBeNull()
  })
})

describe('needsFollowUp', () => {
  it('latest sent + returned + unresolved + open case → the notice', () => {
    expect(needsFollowUp([n({})], null)?.id).toBe('n1')
  })
  it('closed case → null', () => {
    expect(needsFollowUp([n({})], '2026-06-25T00:00:00Z')).toBeNull()
  })
  it('resolved (remail_queued / remailed / acknowledged) → null', () => {
    for (const r of ['remail_queued', 'remailed', 'acknowledged'] as const) {
      expect(needsFollowUp([n({ returnedResolution: r })], null)).toBeNull()
    }
  })
  it('superseded: older returned letter but a NEWER letter was sent → null', () => {
    const rows = [n({ id: 'old', sequence: 1 }), n({ id: 'new', sequence: 2, deliveryStatus: 'delivered', returnedAt: null })]
    expect(needsFollowUp(rows, null)).toBeNull()
  })
  it('latest sent delivered/mailed → null', () => {
    expect(needsFollowUp([n({ deliveryStatus: 'delivered' })], null)).toBeNull()
    expect(needsFollowUp([n({ deliveryStatus: 'mailed' })], null)).toBeNull()
  })
})

describe('returnedAgingDays / agingTone', () => {
  it('days between returned_at and today (PHT date strings)', () => {
    expect(returnedAgingDays('2026-06-20', '2026-07-07')).toBe(17)
    expect(returnedAgingDays(null, '2026-07-07')).toBeNull()
  })
  it('tone thresholds: <amber grey, ≥amber amber, ≥red red', () => {
    const t = { amberDays: 7, redDays: 14 }
    expect(agingTone(3, t)).toBe('grey')
    expect(agingTone(7, t)).toBe('amber')
    expect(agingTone(13, t)).toBe('amber')
    expect(agingTone(14, t)).toBe('red')
    expect(agingTone(null, t)).toBe('grey')
  })
})

describe('awaitingOutcome', () => {
  it('latest sent, still mailed, ≥ staleDays → the notice', () => {
    const rows = [n({ deliveryStatus: 'mailed', dateSent: '2026-06-01', returnedAt: null })]
    expect(awaitingOutcome(rows, '2026-07-07', 30)?.id).toBe('n1')
    expect(awaitingOutcome(rows, '2026-06-15', 30)).toBeNull() // only 14 days
  })
  it('delivered/returned latest → null', () => {
    expect(awaitingOutcome([n({})], '2026-07-07', 30)).toBeNull()
  })
})

describe('bounceCount', () => {
  it('completed re-mail cycles imply prior bounces; current returned adds one', () => {
    expect(bounceCount(0, true)).toBe(1)   // first bounce
    expect(bounceCount(1, true)).toBe(2)   // re-mailed once, bounced again
    expect(bounceCount(1, false)).toBe(1)  // re-mailed once, not (yet) bounced again
  })
})

describe('remailDesync', () => {
  it('real desync: returned + remail_queued + one completed row, no active row → true', () => {
    const notice = { deliveryStatus: 'returned', returnedResolution: 'remail_queued' as const }
    expect(remailDesync(notice, [{ remailedAt: '2026-07-01' }])).toBe(true)
  })
  it('already synced (resolution remailed) → false', () => {
    const notice = { deliveryStatus: 'mailed', returnedResolution: 'remailed' as const }
    expect(remailDesync(notice, [{ remailedAt: '2026-07-01' }])).toBe(false)
  })
  it('no completed rows → false', () => {
    const notice = { deliveryStatus: 'returned', returnedResolution: 'remail_queued' as const }
    expect(remailDesync(notice, [{ remailedAt: null }])).toBe(false)
    expect(remailDesync(notice, [])).toBe(false)
  })
  it('bounced-twice legit: returned + resolution null + one completed row → false', () => {
    const notice = { deliveryStatus: 'returned', returnedResolution: null }
    expect(remailDesync(notice, [{ remailedAt: '2026-07-01' }])).toBe(false)
  })
  it('second cycle in progress: completed row + active row + remail_queued → false', () => {
    const notice = { deliveryStatus: 'returned', returnedResolution: 'remail_queued' as const }
    expect(remailDesync(notice, [{ remailedAt: '2026-07-01' }, { remailedAt: null }])).toBe(false)
  })
})

describe('bounceHint', () => {
  const ri = {
    needsFollowUp: false, resolution: null as string | null, noticeId: 'nid1',
    returnedAt: '2026-06-20', returnedReason: 'moved out',
  }
  it('needsFollowUp → the bounce payload', () => {
    expect(bounceHint({ ...ri, needsFollowUp: true })).toEqual({
      noticeId: 'nid1', returnedAt: '2026-06-20', reason: 'moved out',
    })
  })
  it('written-off (acknowledged) → the bounce payload', () => {
    expect(bounceHint({ ...ri, resolution: 'acknowledged' })).toEqual({
      noticeId: 'nid1', returnedAt: '2026-06-20', reason: 'moved out',
    })
  })
  it('neither condition, or no noticeId → null', () => {
    expect(bounceHint(ri)).toBeNull() // not following up, not acknowledged
    expect(bounceHint({ ...ri, needsFollowUp: true, noticeId: null })).toBeNull()
    expect(bounceHint({ ...ri, resolution: 'remailed' })).toBeNull()
  })
})
