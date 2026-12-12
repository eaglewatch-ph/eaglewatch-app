import { describe, expect, it } from 'vitest'
import {
  bulkDeleteWarnings,
  compareInstants,
  deleteImpact,
  deleteImpactMessage,
  mergeSummary,
  isQuickRestart,
  mergeInstants,
  pairStartsToEnds,
  planDutyMerge,
  type TimelineEntry,
} from '../sa-duty-timeline'

// 2026-10-07 (PHT = UTC+8), the shape that split an SA's day in two:
// 05:58 Start, 15:09:06 End, 15:09:31 Start (25 s later), 18:24 End.
const S1: TimelineEntry = { id: 's1', type: 'start', submitted_at: '2026-10-06T21:58:43Z' }
const E1: TimelineEntry = { id: 'e1', type: 'end', submitted_at: '2026-10-07T07:09:06Z' }
const S2: TimelineEntry = { id: 's2', type: 'start', submitted_at: '2026-10-07T07:09:31Z' }
const E2: TimelineEntry = { id: 'e2', type: 'end', submitted_at: '2026-10-07T10:24:03Z' }
const SPLIT = [S2, E1, E2, S1] // any order in

describe('compareInstants', () => {
  it('orders PostgREST timestamps by time, whatever their fractional digits', () => {
    expect(compareInstants('2026-10-07T07:00:00+00:00', '2026-10-07T07:00:00.1+00:00')).toBeLessThan(0)
    expect(compareInstants('2026-10-07T07:00:00.26803+00:00', '2026-10-07T07:00:00.268031+00:00')).toBeLessThan(0)
    expect(compareInstants('2026-10-07T07:00:00.5Z', '2026-10-07T07:00:00.5+00:00')).toBe(0)
  })
  it('keeps a split duty in time order even when the strings sort the other way', () => {
    const s1 = { id: 's1', type: 'start', submitted_at: '2026-10-07T00:00:00+00:00' }
    const e1 = { id: 'e1', type: 'end', submitted_at: '2026-10-07T07:00:00+00:00' }
    const s2 = { id: 's2', type: 'start', submitted_at: '2026-10-07T07:00:00.1+00:00' }
    const e2 = { id: 'e2', type: 'end', submitted_at: '2026-10-07T10:00:00+00:00' }
    expect(planDutyMerge([s1, e1, s2, e2], 's2')).toMatchObject({ ok: true, deleteIds: ['e1', 's2'] })
  })
})

describe('pairStartsToEnds', () => {
  it('pairs each Start with the first End before the next Start', () => {
    const p = pairStartsToEnds(SPLIT)
    expect(p.get('s1')?.id).toBe('e1')
    expect(p.get('s2')?.id).toBe('e2')
  })

  it('leaves a Start open when another Start comes first, and skips Day-Off rows', () => {
    const dayOff: TimelineEntry = { id: 'd', type: 'day_off', submitted_at: '2026-10-07T07:00:00Z' }
    const p = pairStartsToEnds([S1, dayOff, S2, E2])
    expect(p.get('s1')).toBeNull()
    expect(p.get('s2')?.id).toBe('e2')
    expect(pairStartsToEnds([S1, dayOff, E1]).get('s1')?.id).toBe('e1')
  })
})

describe('deleteImpact', () => {
  it('deleting the End that closes a duty re-opens that duty (the 10-07 delete)', () => {
    expect(deleteImpact(SPLIT, 'e1')).toEqual({ kind: 'reopens_duty', start: S1 })
  })

  it('deleting an End when a later End already follows hands the Start that End', () => {
    const extra: TimelineEntry = { id: 'e1b', type: 'end', submitted_at: '2026-10-07T08:00:00Z' }
    expect(deleteImpact([S1, E1, extra], 'e1')).toEqual({ kind: 'end_moves', start: S1, newEnd: extra })
  })

  it('deleting a Start whose End can join the earlier open duty says so', () => {
    expect(deleteImpact([S1, S2, E2], 's2')).toEqual({ kind: 'end_joins_previous', end: E2, previousStart: S1 })
  })

  it('deleting a Start whose earlier duty is already closed orphans its End', () => {
    expect(deleteImpact(SPLIT, 's2')).toEqual({ kind: 'end_orphaned', end: E2 })
  })

  it('returns null when nothing else changes', () => {
    expect(deleteImpact([S1], 's1')).toBeNull() // an open Start
    expect(deleteImpact([E1], 'e1')).toBeNull() // an End that closes nothing
    expect(deleteImpact(SPLIT, 'missing')).toBeNull()
  })
})

describe('planDutyMerge', () => {
  it('merges a quick restart: removes the End between and the second Start', () => {
    const plan = planDutyMerge(SPLIT, 's2')
    expect(plan).toEqual({ ok: true, deleteIds: ['e1', 's2'], previousStart: S1, previousEnd: E1, mergedEnd: E2 })
  })

  it('merges into a still-open previous duty by removing only the second Start', () => {
    expect(planDutyMerge([S1, S2, E2], 's2')).toEqual({
      ok: true, deleteIds: ['s2'], previousStart: S1, previousEnd: null, mergedEnd: E2,
    })
  })

  it('refuses to fold a duty into a Start left open for over a day', () => {
    const old: TimelineEntry = { id: 's0', type: 'start', submitted_at: '2026-10-02T22:11:11Z' }
    expect(planDutyMerge([old, S2, E2], 's2')).toMatchObject({ ok: false, reason: expect.stringMatching(/24 hours/) })
  })

  it('refuses when the gap after the previous End is over the limit', () => {
    const late: TimelineEntry = { id: 's2', type: 'start', submitted_at: '2026-10-07T08:10:00Z' } // 61 min
    const plan = planDutyMerge([S1, E1, late], 's2')
    expect(plan.ok).toBe(false)
    const atLimit: TimelineEntry = { id: 's2', type: 'start', submitted_at: '2026-10-07T08:09:06Z' } // 60 min
    expect(planDutyMerge([S1, E1, atLimit], 's2').ok).toBe(true)
  })

  it('refuses a first-ever Start, a Day-Off in between, an End row and an unknown id', () => {
    expect(planDutyMerge([S1, E1], 's1').ok).toBe(false)
    const dayOff: TimelineEntry = { id: 'd', type: 'day_off', submitted_at: '2026-10-07T07:09:10Z' }
    expect(planDutyMerge([S1, E1, dayOff, S2], 's2').ok).toBe(false)
    expect(planDutyMerge(SPLIT, 'e2').ok).toBe(false)
    expect(planDutyMerge(SPLIT, 'nope').ok).toBe(false)
  })

  it('refuses when the End before this Start closes no duty', () => {
    expect(planDutyMerge([E1, S2], 's2').ok).toBe(false)
  })
})

describe('isQuickRestart', () => {
  const end = '2026-10-07T07:09:06Z'
  const at = (iso: string) => new Date(iso).getTime()
  it('is true inside the 15-minute window and false at or past it', () => {
    expect(isQuickRestart(end, at('2026-10-07T07:09:31Z'))).toBe(true)
    expect(isQuickRestart(end, at('2026-10-07T07:23:59Z'))).toBe(true)
    expect(isQuickRestart(end, at('2026-10-07T07:24:06Z'))).toBe(false)
  })
  it('never fires on bad data', () => {
    expect(isQuickRestart('garbage', at(end))).toBe(false)
  })
})

describe('deleteImpactMessage', () => {
  it('names the duty a deleted End re-opens, in Manila time', () => {
    expect(deleteImpactMessage({ kind: 'reopens_duty', start: S1 })).toMatch(/closes the duty started Oct 7, 2026,? 5:58 AM/)
  })
  it('says a deleted Start hands its End to the earlier duty', () => {
    expect(deleteImpactMessage({ kind: 'end_joins_previous', end: E2, previousStart: S1 })).toMatch(/6:24 PM.*5:58 AM.*one duty/)
  })
})

describe('bulkDeleteWarnings', () => {
  const sa = <T extends TimelineEntry>(e: T) => ({ ...e, sa_id: 'sa1' })
  const ALL = SPLIT.map(sa)
  it('counts a duty left open when only its End goes', () => {
    expect(bulkDeleteWarnings(new Set(['e2']), ALL)).toEqual({ reopened: 1, joined: 0, detached: 0 })
  })
  it('reads deleting the End and the restart Start as one merged duty, not an open one', () => {
    expect(bulkDeleteWarnings(new Set(['e1', 's2']), ALL)).toEqual({ reopened: 0, joined: 1, detached: 0 })
  })
  it('counts an End left closing nothing when its Start goes', () => {
    expect(bulkDeleteWarnings(new Set(['s2']), ALL)).toEqual({ reopened: 0, joined: 0, detached: 1 })
  })
  it('a whole duty, or another SA, changes nothing', () => {
    expect(bulkDeleteWarnings(new Set(['s2', 'e2']), ALL)).toEqual({ reopened: 0, joined: 0, detached: 0 })
    const other = [{ id: 'x1', type: 'start', submitted_at: S1.submitted_at, sa_id: 'sa2' }]
    expect(bulkDeleteWarnings(new Set(['x1']), [...ALL, ...other])).toEqual({ reopened: 0, joined: 0, detached: 0 })
  })
})

describe('mergeSummary', () => {
  it('spells out the merged duty and what goes to Trash', () => {
    const plan = planDutyMerge(SPLIT, 's2')
    if (!plan.ok) throw new Error('expected a plan')
    const text = mergeSummary(plan, S2.submitted_at)
    expect(text).toMatch(/from Oct 7, 2026,? 5:58 AM to Oct 7, 2026,? 6:24 PM/)
    expect(text).toMatch(/End of Duty at Oct 7, 2026,? 3:09 PM and this Start of Duty/)
  })
})

describe('mergeInstants', () => {
  // 2026-05-14 23:30Z (previous Start, kept) and 2026-05-15 00:10Z (the Start the merge deletes), no End anywhere.
  const PREV: TimelineEntry = { id: 'p', type: 'start', submitted_at: '2026-05-14T23:30:00Z' }
  const CUR: TimelineEntry = { id: 'c', type: 'start', submitted_at: '2026-05-15T00:10:00Z' }

  it('includes the instant of the Start being deleted (a MergePlan carries it only inside deleteIds)', () => {
    const tl = [PREV, CUR]
    const plan = planDutyMerge(tl, 'c')
    if (!plan.ok) throw new Error('plan should be ok')
    expect(plan.deleteIds).toEqual(['c'])
    expect(mergeInstants(plan, tl)).toEqual(['2026-05-14T23:30:00Z', '2026-05-15T00:10:00Z'])
  })

  it('covers every deleted row, the previous Start and the merged End, de-duplicated and oldest first', () => {
    const plan = planDutyMerge(SPLIT, 's2')
    if (!plan.ok) throw new Error('plan should be ok')
    expect(mergeInstants(plan, SPLIT)).toEqual([S1, E1, S2, E2].map((e) => e.submitted_at))
    // the same instant under two rows counts once
    const twin: TimelineEntry = { ...E2, id: 'e2b', type: 'day_off' }
    expect(mergeInstants(plan, [...SPLIT, twin])).toHaveLength(4)
  })

  it('keeps the original strings (microseconds survive) and orders by instant, not by text', () => {
    const a: TimelineEntry = { id: 'a', type: 'start', submitted_at: '2026-05-05T10:00:00.26803+00:00' }
    const b: TimelineEntry = { id: 'b', type: 'start', submitted_at: '2026-05-05T10:00:00+00:00' }
    const plan = planDutyMerge([b, a], 'a')
    if (!plan.ok) throw new Error('plan should be ok')
    expect(mergeInstants(plan, [b, a])).toEqual(['2026-05-05T10:00:00+00:00', '2026-05-05T10:00:00.26803+00:00'])
  })
})
