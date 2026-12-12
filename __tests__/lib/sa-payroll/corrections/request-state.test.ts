import { describe, it, expect } from 'vitest'
import {
  DECLINED_VISIBLE_DAYS, requestStatesBySoundoff, pendingForPeriod, pendingBySoundoff, pendingBySa,
  type RequestRow, type PendingRequest,
} from '@/lib/sa-payroll/corrections/request-state'

const NOW = Date.parse('2026-05-20T12:00:00Z')
const DAY = 86_400_000
const ago = (days: number) => new Date(NOW - days * DAY).toISOString()
const row = (o: Partial<RequestRow> = {}): RequestRow => ({
  id: 'c1', soundoffId: 's1', kind: 'add_end', status: 'requested', requestedAt: ago(1), decidedAt: null, decisionNote: null, ...o,
})

describe('requestStatesBySoundoff', () => {
  it('a requested row is pending with its id, time and kind', () => {
    const out = requestStatesBySoundoff([row({ id: 'c9', kind: 'trash', requestedAt: ago(2) })], NOW)
    expect(out.s1).toEqual({ state: 'pending', correctionId: 'c9', requestedAt: ago(2), kind: 'trash' })
  })

  it('a rejected row decided 3 days ago is declined with the reviewer note', () => {
    const out = requestStatesBySoundoff([row({ status: 'rejected', decidedAt: ago(3), decisionNote: 'Not a mistake' })], NOW)
    expect(out.s1).toEqual({ state: 'declined', decidedAt: ago(3), note: 'Not a mistake' })
  })

  it('a rejected row decided 31 days ago is not shown (absent => callers read none)', () => {
    expect(DECLINED_VISIBLE_DAYS).toBe(30)
    const out = requestStatesBySoundoff([row({ status: 'rejected', decidedAt: ago(31), decisionNote: 'old' })], NOW)
    expect(out.s1).toBeUndefined()
  })

  it('pending beats declined, whichever order the rows arrive in', () => {
    const rejected = row({ id: 'c-old', status: 'rejected', decidedAt: ago(5), decisionNote: 'no' })
    const requested = row({ id: 'c-new', status: 'requested', requestedAt: ago(1) })
    for (const rows of [[rejected, requested], [requested, rejected]]) {
      expect(requestStatesBySoundoff(rows, NOW).s1).toMatchObject({ state: 'pending', correctionId: 'c-new' })
    }
  })

  it('two rejected rows: the newest decision wins, in either order', () => {
    const older = row({ id: 'a', status: 'rejected', decidedAt: ago(10), decisionNote: 'older' })
    const newer = row({ id: 'b', status: 'rejected', decidedAt: ago(2), decisionNote: 'newer' })
    for (const rows of [[older, newer], [newer, older]]) {
      expect(requestStatesBySoundoff(rows, NOW).s1).toEqual({ state: 'declined', decidedAt: ago(2), note: 'newer' })
    }
  })

  it('the newest wins with the SAME date fallback as the age check (decidedAt ?? requestedAt), in either order', () => {
    const older = row({ id: 'a', status: 'rejected', requestedAt: ago(10), decidedAt: null, decisionNote: 'older' })
    const newer = row({ id: 'b', status: 'rejected', requestedAt: ago(2), decidedAt: null, decisionNote: 'newer' })
    for (const rows of [[older, newer], [newer, older]]) {
      expect(requestStatesBySoundoff(rows, NOW).s1).toEqual({ state: 'declined', decidedAt: null, note: 'newer' })
    }
  })

  it('a sound-off with no rows is absent; other sound-offs are independent', () => {
    const out = requestStatesBySoundoff([row({ soundoffId: 's2' })], NOW)
    expect(out.s1).toBeUndefined()
    expect(out.s2?.state).toBe('pending')
  })

  it('never produces stale (that state is client-side only) and does not read the clock', () => {
    const rows = [row(), row({ soundoffId: 's2', status: 'rejected', decidedAt: ago(1), decisionNote: null })]
    expect(Object.values(requestStatesBySoundoff(rows, NOW)).some((s) => s.state === 'stale')).toBe(false)
    // nowMs is the only clock: the same rows 40 days later drop the decline
    expect(requestStatesBySoundoff(rows, NOW + 40 * DAY).s2).toBeUndefined()
  })
})

const pend = (o: Partial<PendingRequest> = {}): PendingRequest => ({
  id: 'p1', saId: 'sa1', soundoffId: 's1', kind: 'add_end', requestedAt: ago(1), targetAt: '2026-05-10T04:00:00.000Z', ...o,
})

describe('pendingForPeriod', () => {
  it('uses the PHT day: 2026-05-15T16:30:00Z (16 May 00:30 PHT) is in 16-31, NOT in 1-15', () => {
    const p = pend({ targetAt: '2026-05-15T16:30:00Z' })
    expect(pendingForPeriod([p], 'sa1', '2026-05-16', '2026-05-31')).toEqual([p])
    expect(pendingForPeriod([p], 'sa1', '2026-05-01', '2026-05-15')).toEqual([])
  })

  it('an unreadable targetAt (a forged snapshot) is in no period and does not throw; it still counts in pendingBySa', () => {
    const p = pend({ targetAt: 'garbage' })
    expect(() => pendingForPeriod([p], 'sa1', '2026-05-01', '2026-05-31')).not.toThrow()
    expect(pendingForPeriod([p], 'sa1', '2026-05-01', '2026-05-31')).toEqual([])
    expect(pendingBySa([p])).toEqual({ sa1: 1 })
  })

  it('a row with no target time belongs to no period but still counts in pendingBySa', () => {
    const p = pend({ targetAt: null })
    expect(pendingForPeriod([p], 'sa1', '2026-05-01', '2026-05-31')).toEqual([])
    expect(pendingBySa([p])).toEqual({ sa1: 1 })
  })

  it('excludes another SA and the period edges are inclusive', () => {
    const mine = pend({ id: 'a', targetAt: '2026-05-01T00:00:00Z' })     // 1 May 08:00 PHT
    const edge = pend({ id: 'b', targetAt: '2026-05-15T15:59:00Z' })     // 15 May 23:59 PHT
    const other = pend({ id: 'c', saId: 'sa2' })
    expect(pendingForPeriod([mine, edge, other], 'sa1', '2026-05-01', '2026-05-15').map((p) => p.id)).toEqual(['a', 'b'])
  })
})

describe('pendingBySoundoff / pendingBySa', () => {
  it('keys by sound-off id', () => {
    const a = pend({ id: 'a', soundoffId: 's1' })
    const b = pend({ id: 'b', soundoffId: 's2' })
    expect(pendingBySoundoff([a, b])).toEqual({ s1: a, s2: b })
  })
  it('counts per SA', () => {
    expect(pendingBySa([pend({ id: 'a' }), pend({ id: 'b', soundoffId: 's2' }), pend({ id: 'c', saId: 'sa2' })])).toEqual({ sa1: 2, sa2: 1 })
  })
})
