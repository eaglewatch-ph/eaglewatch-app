// lib/post-proposals/compare.test.ts
import { describe, expect, it, vi } from 'vitest'
import { todayPHT } from '@/lib/datetime/pht'
import { comparePostsToIdof, describeShiftDelta, hasPermanentAuthorisation, permanentAuthorisation } from './compare'
import { etonPosts, idofLine, livePost } from './test-fixtures'

const TODAY = '2026-09-24' // a Thursday

describe('permanentAuthorisation — 7-day horizon anchored on today PHT', () => {
  it('counts a line starting today on every weekday', () => {
    const a = permanentAuthorisation([idofLine({ ds: 2, start: TODAY })], TODAY)
    expect(a.DS.thursday).toBe(2); expect(a.DS.wednesday).toBe(2) // next Wed = 2026-09-30
  })
  it('a line starting tomorrow misses only today\'s weekday', () => {
    const a = permanentAuthorisation([idofLine({ ds: 1, start: '2026-09-25' })], TODAY)
    expect(a.DS.thursday).toBe(0); expect(a.DS.friday).toBe(1)
  })
  it('a line starting in 6 days counts only that weekday; in 7 days counts nothing', () => {
    expect(permanentAuthorisation([idofLine({ ds: 1, start: '2026-09-30' })], TODAY).DS.wednesday).toBe(1)
    const seven = permanentAuthorisation([idofLine({ ds: 1, start: '2026-10-01' })], TODAY)
    expect(Object.values(seven.DS).every(n => n === 0)).toBe(true)
  })
  it('an end date inside the window stops counting after it', () => {
    const a = permanentAuthorisation([idofLine({ ds: 1, start: '2026-01-01', end: '2026-09-26' })], TODAY)
    expect(a.DS.saturday).toBe(1); expect(a.DS.sunday).toBe(0)
  })
  it('ignores temporary lines', () => {
    const a = permanentAuthorisation([idofLine({ ds: 3, postType: 'temporary' })], TODAY)
    expect(a.DS.monday).toBe(0)
  })

  it('PHT midnight (23:59 vs 00:00 Manila) flips todayPHT() and the horizon with it', () => {
    // 2026-09-24 is a Thursday; 2026-10-01 (7 days later, also a Thursday) is
    // the day exactly on the horizon boundary: outside the 0..+6 window when
    // anchored on 2026-09-24, inside it when anchored on 2026-09-25.
    const line = idofLine({ ds: 1, start: '2026-10-01' })
    try {
      vi.useFakeTimers()
      vi.setSystemTime(new Date('2026-09-24T15:59:00Z')) // 23:59 Manila, still the 24th
      expect(todayPHT()).toBe('2026-09-24')
      expect(permanentAuthorisation([line], todayPHT()).DS.thursday).toBe(0)

      vi.setSystemTime(new Date('2026-09-24T16:00:00Z')) // 00:00 Manila, one minute later — now the 25th
      expect(todayPHT()).toBe('2026-09-25')
      expect(permanentAuthorisation([line], todayPHT()).DS.thursday).toBe(1)
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('hasPermanentAuthorisation', () => {
  it('true when at least one DS/NS × weekday cell is authorized', () => {
    const a = permanentAuthorisation([idofLine({ ds: 1, start: TODAY })], TODAY)
    expect(hasPermanentAuthorisation(a)).toBe(true)
  })
  it('false when the grid is all zeros (no permanent IDOF in force)', () => {
    const a = permanentAuthorisation([idofLine({ ds: 3, postType: 'temporary' })], TODAY)
    expect(hasPermanentAuthorisation(a)).toBe(false)
  })
  it('false with no IDOF rows at all', () => {
    expect(hasPermanentAuthorisation(permanentAuthorisation([], TODAY))).toBe(false)
  })
})

describe('comparePostsToIdof', () => {
  it('Eton before-state mismatches: DS +1 every day, NS −1 every day', () => {
    const r = comparePostsToIdof(etonPosts(), [idofLine({ ds: 75, ns: 59 })], TODAY)
    expect(r.mismatch).toBe(true)
    expect(r.summary).toEqual({ DS: '+1 every day', NS: '−1 every day' })
  })
  it('a BOTH post counts on both shifts; temporary and inactive posts never count', () => {
    const posts = [
      livePost({ post_code: 'B1', shift_filter: 'BOTH' }),
      livePost({ post_code: 'T1', shift_filter: 'DS', post_type: 'temporary' }),
      livePost({ post_code: 'X1', shift_filter: 'DS', is_active: false }),
    ]
    const r = comparePostsToIdof(posts, [idofLine({ ds: 1, ns: 1 })], TODAY)
    expect(r.mismatch).toBe(false); expect(r.summary).toEqual({ DS: '✓', NS: '✓' })
  })
})

describe('describeShiftDelta', () => {
  it('lists mixed weekday deltas in weekday order', () => {
    expect(describeShiftDelta({ monday: 1, sunday: -1 })).toBe('Mon +1 · Sun −1')
  })
})
