import { describe, it, expect } from 'vitest'
import {
  effectiveDueAt, recertState, examPassedInCurrentCycle,
  lessonIdsToResetForScope, latestTimestamp, DUE_SOON_DAYS,
  nextRefresherTier, currentVersionAckLessonIds,
  RECERT_DUE_SOON_TIER, RECERT_OVERDUE_TIER,
} from '@/lib/training/recert'

const DAY = 24 * 60 * 60 * 1000

describe('effectiveDueAt', () => {
  it('adds whole days', () => {
    // 2026 is not a leap year: Jan(31 remaining→Feb) + Feb(28) + Mar(31) = 90 days → Apr 1.
    expect(effectiveDueAt('2026-01-01T00:00:00.000Z', 90, 'days')).toBe('2026-04-01T00:00:00.000Z')
  })
  it('adds calendar months', () => {
    expect(effectiveDueAt('2026-01-15T00:00:00.000Z', 6, 'months')).toBe('2026-07-15T00:00:00.000Z')
  })
  it('rolls a month-end overflow forward (JS Date semantics)', () => {
    // Jan 31 + 1 month → Mar 3 (Feb has no 31st) — documented behavior.
    expect(effectiveDueAt('2026-01-31T00:00:00.000Z', 1, 'months')).toBe('2026-03-03T00:00:00.000Z')
  })
})

describe('recertState', () => {
  const now = Date.parse('2026-06-19T00:00:00.000Z')
  it('returns none when there is no due date', () => {
    expect(recertState(null, now)).toBe('none')
  })
  it('returns overdue when past due', () => {
    expect(recertState('2026-06-18T00:00:00.000Z', now)).toBe('overdue')
  })
  it('returns due_soon when due is exactly now (not strictly past)', () => {
    expect(recertState(new Date(now).toISOString(), now)).toBe('due_soon')
  })
  it('returns due_soon within the threshold', () => {
    expect(recertState(new Date(now + 5 * DAY).toISOString(), now)).toBe('due_soon')
  })
  it('returns up_to_date well before due', () => {
    expect(recertState(new Date(now + (DUE_SOON_DAYS + 10) * DAY).toISOString(), now)).toBe('up_to_date')
  })
  it('honors a wider custom dueSoonDays window (20 days out)', () => {
    const dueIn20 = new Date(now + 20 * DAY).toISOString()
    expect(recertState(dueIn20, now)).toBe('up_to_date')       // default 14 → not yet due_soon
    expect(recertState(dueIn20, now, 30)).toBe('due_soon')      // widened to 30 → due_soon
  })
  it('honors a narrower custom dueSoonDays window (10 days out)', () => {
    const dueIn10 = new Date(now + 10 * DAY).toISOString()
    expect(recertState(dueIn10, now)).toBe('due_soon')          // default 14 → due_soon
    expect(recertState(dueIn10, now, 7)).toBe('up_to_date')     // narrowed to 7 → not yet
  })
  it('overdue is window-independent', () => {
    expect(recertState('2026-06-18T00:00:00.000Z', now, 1)).toBe('overdue')
    expect(recertState('2026-06-18T00:00:00.000Z', now, 365)).toBe('overdue')
  })
})

describe('examPassedInCurrentCycle', () => {
  it('false when there are no passing attempts', () => {
    expect(examPassedInCurrentCycle([], '2026-01-01T00:00:00.000Z')).toBe(false)
  })
  it('legacy (no current cycle): any pass counts', () => {
    expect(examPassedInCurrentCycle(['2025-01-01T00:00:00.000Z'], null)).toBe(true)
  })
  it('a pass before the cycle start does NOT count', () => {
    expect(examPassedInCurrentCycle(['2026-01-01T00:00:00.000Z'], '2026-02-01T00:00:00.000Z')).toBe(false)
  })
  it('a pass at/after the cycle start counts', () => {
    expect(examPassedInCurrentCycle(['2026-02-02T00:00:00.000Z'], '2026-02-01T00:00:00.000Z')).toBe(true)
  })
})

describe('lessonIdsToResetForScope', () => {
  const lessons = [
    { id: 'v1', type: 'video' as const },
    { id: 'au1', type: 'audio' as const },
    { id: 'g1', type: 'guide' as const },
    { id: 'a1', type: 'acknowledgement' as const },
  ]
  it('full → all non-acknowledgement lessons', () => {
    expect(lessonIdsToResetForScope(lessons, 'full').sort()).toEqual(['au1', 'g1', 'v1'])
  })
  it('exam_only → none', () => {
    expect(lessonIdsToResetForScope(lessons, 'exam_only')).toEqual([])
  })
})

describe('latestTimestamp', () => {
  it('returns the max non-null ISO string', () => {
    expect(latestTimestamp(['2026-01-01T00:00:00.000Z', null, '2026-03-01T00:00:00.000Z']))
      .toBe('2026-03-01T00:00:00.000Z')
  })
  it('returns null when all null/empty', () => {
    expect(latestTimestamp([null, undefined])).toBeNull()
  })
})

describe('nextRefresherTier', () => {
  it('fires due_soon (tier 1) then overdue (tier 2), once each', () => {
    expect(nextRefresherTier('due_soon', [])).toBe(RECERT_DUE_SOON_TIER)
    expect(nextRefresherTier('due_soon', [RECERT_DUE_SOON_TIER])).toBeNull()
    expect(nextRefresherTier('overdue', [RECERT_DUE_SOON_TIER])).toBe(RECERT_OVERDUE_TIER)
    expect(nextRefresherTier('overdue', [RECERT_DUE_SOON_TIER, RECERT_OVERDUE_TIER])).toBeNull()
  })
  it('jumps straight to overdue (cadence shortened) without a prior due_soon', () => {
    expect(nextRefresherTier('overdue', [])).toBe(RECERT_OVERDUE_TIER)
  })
  it('never fires for up_to_date / none', () => {
    expect(nextRefresherTier('up_to_date', [])).toBeNull()
    expect(nextRefresherTier('none', [])).toBeNull()
  })
})

describe('currentVersionAckLessonIds', () => {
  const vbl = new Map<string, number>([['l1', 2], ['l2', 1]])
  it('counts an ack only when its content_version matches the module current version', () => {
    const set = currentVersionAckLessonIds(
      [{ lesson_id: 'l1', content_version: 2 }, { lesson_id: 'l2', content_version: 1 }], vbl)
    expect(set.has('l1')).toBe(true)
    expect(set.has('l2')).toBe(true)
  })
  it('excludes a stale ack after a version bump', () => {
    const set = currentVersionAckLessonIds([{ lesson_id: 'l1', content_version: 1 }], vbl)
    expect(set.has('l1')).toBe(false)   // module l1 is now version 2
  })
  it('falls back to counting when the module version is unknown (backward-compatible)', () => {
    const set = currentVersionAckLessonIds([{ lesson_id: 'lx', content_version: 9 }], vbl)
    expect(set.has('lx')).toBe(true)
  })
})
