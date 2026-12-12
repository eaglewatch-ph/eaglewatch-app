import { describe, it, expect } from 'vitest'
import { committedInstants, fixOfRow, fixTouchesPeriod, type CommittedFix } from '@/lib/sa-payroll/corrections/period-touch'

const P1 = { start_date: '2026-05-01', end_date: '2026-05-15' }
const P2 = { start_date: '2026-05-16', end_date: '2026-05-31' }
// fix(target snapshot instant, SA-proposed time, reviewer time) -> what the stored row holds
const fix = (snapAt: string | null, proposedAt: string | null = null, reviewerProposedAt: string | null = null): CommittedFix =>
  ({ targetSnapshot: snapAt === null ? null : { submitted_at: snapAt }, proposedAt, reviewerProposedAt })
const touches = (f: CommittedFix) => [fixTouchesPeriod(f, P1), fixTouchesPeriod(f, P2)]

describe('fixTouchesPeriod: the duty the fix changed has a Start or End on a PHT date inside the period', () => {
  it('a SAME-DAY May 16 duty (add_end, 09:00 -> 17:00 PHT) counts on 16-31 ONLY, not on 1-15', () => {
    expect(touches(fix('2026-05-16T01:00:00.000Z', '2026-05-16T09:00:00.000Z'))).toEqual([false, true])
  })
  it('a SAME-DAY May 15 duty counts on 1-15 ONLY', () => {
    expect(touches(fix('2026-05-15T01:00:00.000Z', '2026-05-15T09:00:00.000Z'))).toEqual([true, false])
  })
  it('an OVERNIGHT duty, Start May 15 22:00 PHT -> End May 16 02:00 PHT (add_end), counts on BOTH', () => {
    expect(touches(fix('2026-05-15T14:00:00.000Z', '2026-05-15T18:00:00.000Z'))).toEqual([true, true])
  })
  it('an OVERNIGHT duty fixed with add_start (target End May 16 04:00 PHT, new Start May 15 22:00 PHT) counts on BOTH', () => {
    expect(touches(fix('2026-05-15T20:00:00.000Z', '2026-05-15T14:00:00.000Z'))).toEqual([true, true])
  })
  it('the reviewer time replaces the SA time: the SA asked the 16th (10:00 PHT), the reviewer applied the 15th (22:00 PHT) -> 1-15 ONLY', () => {
    // target Start 05-15T08:00Z (16:00 PHT 15th); the SA asked 05-16T02:00Z (18h later: a valid add_end); the reviewer applied 05-15T14:00Z.
    expect(touches(fix('2026-05-15T08:00:00.000Z', '2026-05-16T02:00:00.000Z', '2026-05-15T14:00:00.000Z'))).toEqual([true, false])
    // the SA's own ask WITHOUT the adjustment does reach 16-31 (what the pre-A8 code would have counted)
    expect(touches(fix('2026-05-15T08:00:00.000Z', '2026-05-16T02:00:00.000Z'))).toEqual([true, true])
  })
  it('the reviewer moved the time INTO the next day: asked May 15 22:00 PHT, applied May 16 01:00 PHT -> BOTH (the Start is still on the 15th)', () => {
    expect(touches(fix('2026-05-15T08:00:00.000Z', '2026-05-15T14:00:00.000Z', '2026-05-15T17:00:00.000Z'))).toEqual([true, true])
    expect(touches(fix('2026-05-15T08:00:00.000Z', '2026-05-15T14:00:00.000Z'))).toEqual([true, false])
  })
  it('correct_time: the moved sound-off counts where it was AND where it is now (10:00 PHT May 16 -> 23:00 PHT May 15 -> both); within one period only that period', () => {
    expect(touches(fix('2026-05-16T02:00:00.000Z', '2026-05-15T15:00:00.000Z'))).toEqual([true, true])
    expect(touches(fix('2026-05-05T01:00:00.000Z', '2026-05-05T02:00:00.000Z'))).toEqual([true, false])
    expect(touches(fix('2026-05-20T01:00:00.000Z', '2026-05-20T03:00:00.000Z'))).toEqual([false, true])
  })
  it('the day is the PHT day, not the UTC day: 05-15T16:00:00.000Z is May 16 00:00 PHT (16-31 only); 05-15T15:59:59.999Z is May 15 23:59 PHT (1-15 only); 05-31T16:00Z is June 1 (neither)', () => {
    expect(touches(fix('2026-05-15T16:00:00.000Z'))).toEqual([false, true])
    expect(touches(fix('2026-05-15T15:59:59.999Z'))).toEqual([true, false])
    expect(touches(fix('2026-05-31T16:00:00.000Z'))).toEqual([false, false])
  })
  it('kinds without a time (trash, day off) are judged by the target alone', () => {
    expect(touches(fix('2026-05-05T01:00:00.000Z', null, null))).toEqual([true, false])
  })
  it('a period that is not a bi-monthly SA period is never touched', () => {
    expect(fixTouchesPeriod(fix('2026-05-10T00:00:00.000Z'), { start_date: '2026-05-05', end_date: '2026-05-20' })).toBe(false)
  })
  it('STRICT: an unreadable stored instant throws (the caller shows unknown) instead of being skipped', () => {
    expect(() => fixTouchesPeriod(fix(null), P1)).toThrow()
    expect(() => fixTouchesPeriod({ targetSnapshot: { submitted_at: 'garbage' }, proposedAt: null, reviewerProposedAt: null }, P1)).toThrow()
    expect(() => fixTouchesPeriod({ targetSnapshot: { id: 'x' }, proposedAt: null, reviewerProposedAt: null }, P1)).toThrow()
    expect(() => fixTouchesPeriod(fix('2026-05-05T01:00:00.000Z', 'garbage'), P1)).toThrow()
    expect(() => fixTouchesPeriod(fix('2026-05-05T01:00:00.000Z', '2026-05-05T02:00:00.000Z', 'garbage'), P1)).toThrow()
    expect(() => fixTouchesPeriod(fix(null), { start_date: '2026-05-05', end_date: '2026-05-20' })).toThrow()   // unreadable even for a period it could never touch
  })
})
describe('committedInstants / fixOfRow', () => {
  it('the instants are {snapshot, reviewer ?? proposed}; a row maps its snake_case columns', () => {
    expect(committedInstants(fix('2026-05-05T01:00:00.000Z', '2026-05-05T02:00:00.000Z', '2026-05-05T03:00:00.000Z'))).toEqual(['2026-05-05T01:00:00.000Z', '2026-05-05T03:00:00.000Z'])
    expect(committedInstants(fix('2026-05-05T01:00:00.000Z', '2026-05-05T02:00:00.000Z'))).toEqual(['2026-05-05T01:00:00.000Z', '2026-05-05T02:00:00.000Z'])
    expect(committedInstants(fix('2026-05-05T01:00:00.000Z'))).toEqual(['2026-05-05T01:00:00.000Z'])
    expect(fixOfRow({ target_snapshot: { submitted_at: 'a' }, proposed_at: 'b', reviewer_proposed_at: 'c' })).toEqual({ targetSnapshot: { submitted_at: 'a' }, proposedAt: 'b', reviewerProposedAt: 'c' })
  })
})
