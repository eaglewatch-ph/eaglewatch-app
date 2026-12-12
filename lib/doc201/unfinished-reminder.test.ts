import { describe, it, expect } from 'vitest'
import {
  decideDoc201UnfinishedNudges,
  parseUnfinishedNudgeCursor,
  formatUnfinishedNudgeCursor,
  unfinishedNudgeText,
  unfinishedForLabel,
  type UnfinishedBatchRef,
} from '@/lib/doc201/unfinished-reminder'

const NOW = Date.parse('2026-10-30T06:00:00Z') // 14:00 PHT
const minsAgo = (m: number) => new Date(NOW - m * 60_000).toISOString()
const row = (id: string, state: UnfinishedBatchRef['state'], mins: number): UnfinishedBatchRef => ({
  importId: id, state, unfinishedSince: minsAgo(mins),
})
const decide = (rows: UnfinishedBatchRef[], cursor: Record<string, string> = {}, today = '2026-10-30', nowMs = NOW) =>
  decideDoc201UnfinishedNudges({ rows, cursor, nowMs, today })

describe('decideDoc201UnfinishedNudges - overdue threshold', () => {
  it('under an hour is not overdue', () => {
    expect(decide([row('a', 'stopped', 59)]).overdue).toEqual([])
  })
  it('exactly 60 minutes is not overdue (strictly over an hour)', () => {
    expect(decide([row('a', 'stopped', 60)]).overdue).toEqual([])
  })
  it('61 minutes is overdue and due', () => {
    const d = decide([row('a', 'stopped', 61)])
    expect(d.overdue.map((r) => r.importId)).toEqual(['a'])
    expect(d.due.map((r) => r.importId)).toEqual(['a'])
  })
  it('a saving batch is never overdue, however old its claim looks', () => {
    expect(decide([row('a', 'saving', 500)]).overdue).toEqual([])
  })
  it('superseded batches are included', () => {
    expect(decide([row('a', 'superseded', 120)]).due.map((r) => r.importId)).toEqual(['a'])
  })
  it('a missing state or an unparseable instant is not overdue', () => {
    expect(decide([row('a', undefined, 500), { importId: 'b', state: 'stopped', unfinishedSince: 'nope' }]).overdue).toEqual([])
  })
  it('has no cap: 25 overdue batches are all due', () => {
    const rows = Array.from({ length: 25 }, (_, i) => row(`id-${i}`, 'stopped', 90))
    const d = decide(rows)
    expect(d.unfinished).toBe(25)
    expect(d.due).toHaveLength(25)
    expect(Object.keys(d.nextCursor)).toHaveLength(25)
  })
})

describe('decideDoc201UnfinishedNudges - dedupe and cursor', () => {
  it('already nudged today is overdue but not due', () => {
    const d = decide([row('a', 'stopped', 200)], { a: '2026-10-30' })
    expect(d.overdue).toHaveLength(1)
    expect(d.due).toEqual([])
    expect(d.cursorChanged).toBe(false)
  })
  it('nudged yesterday is due again and restamped today', () => {
    const d = decide([row('a', 'stopped', 200)], { a: '2026-10-29' })
    expect(d.due).toHaveLength(1)
    expect(d.nextCursor).toEqual({ a: '2026-10-30' })
    expect(d.cursorChanged).toBe(true)
  })
  it('PHT day rollover: stamped on the 30th is silent that day and due again on the 31st', () => {
    const before = decide([row('a', 'stopped', 600)], { a: '2026-10-30' }, '2026-10-30')
    expect(before.due).toEqual([])
    const after = decide([row('a', 'stopped', 600)], { a: '2026-10-30' }, '2026-10-31')
    expect(after.due).toHaveLength(1)
  })
  it('notified, then saving, then overdue again the same day: no second nudge', () => {
    const first = decide([row('a', 'stopped', 100)])
    expect(first.due).toHaveLength(1)
    const whileSaving = decide([row('a', 'saving', 100)], first.nextCursor)
    expect(whileSaving.nextCursor).toEqual({ a: '2026-10-30' })
    const again = decide([row('a', 'stopped', 130)], whileSaving.nextCursor)
    expect(again.overdue).toHaveLength(1)
    expect(again.due).toEqual([])
  })
  it('keeps the stamp of an unfinished batch that is under an hour old', () => {
    const d = decide([row('a', 'stopped', 10)], { a: '2026-10-30' })
    expect(d.nextCursor).toEqual({ a: '2026-10-30' })
  })
  it('prunes only ids that are gone from the read, and reports the change', () => {
    const d = decide([row('a', 'stopped', 200)], { a: '2026-10-30', gone: '2026-10-29' })
    expect(d.nextCursor).toEqual({ a: '2026-10-30' })
    expect(d.cursorChanged).toBe(true)
    expect(d.due).toEqual([])
  })
  it('an empty read prunes everything', () => {
    const d = decide([], { gone: '2026-10-29' })
    expect(d.nextCursor).toEqual({})
    expect(d.cursorChanged).toBe(true)
    expect(d.unfinished).toBe(0)
  })
  it('an empty read with an empty cursor changes nothing', () => {
    expect(decide([]).cursorChanged).toBe(false)
  })
})

describe('parseUnfinishedNudgeCursor', () => {
  it('round-trips', () => {
    const c = { a: '2026-10-30', b: '2026-10-29' }
    expect(parseUnfinishedNudgeCursor(formatUnfinishedNudgeCursor(c))).toEqual(c)
  })
  it.each([[undefined], [null], [''], ['{not json'], ['[]'], ['"x"'], ['42'], [{}], [7]])('malformed %p reads as {}', (raw) => {
    expect(parseUnfinishedNudgeCursor(raw)).toEqual({})
  })
  it('drops stamps that are not YYYY-MM-DD', () => {
    expect(parseUnfinishedNudgeCursor('{"a":"2026-10-30","b":"yesterday","c":5}')).toEqual({ a: '2026-10-30' })
  })
})

describe('unfinishedNudgeText', () => {
  it('one stopped batch', () => {
    const t = unfinishedNudgeText([row('a', 'stopped', 200)], NOW)
    expect(t.title).toBe('201 import left unfinished')
    expect(t.body).toBe('A 201 list import has been unfinished for over 3 hours. Open 201 Files Audit → Import and press Finish import.')
    expect(t).toMatchObject({ stopped: 1, superseded: 0 })
  })
  it('one superseded batch says it is out of date and to discard', () => {
    const t = unfinishedNudgeText([row('a', 'superseded', 65)], NOW)
    expect(t.body).toContain('unfinished for over 1 hour,')
    expect(t.body).toContain('a newer import has since been saved, so it is out of date')
    expect(t.body).toContain('Discard it.')
    expect(t).toMatchObject({ stopped: 0, superseded: 1 })
  })
  it('mixed plural uses the oldest age and both remedies', () => {
    const t = unfinishedNudgeText([row('a', 'stopped', 200), row('b', 'superseded', 3 * 24 * 60), row('c', 'stopped', 90)], NOW)
    expect(t.title).toBe('3 201 imports left unfinished')
    expect(t.body).toContain('the oldest for over 3 days')
    expect(t.body).toContain('press Finish import on the 2 that stopped')
    expect(t.body).toContain('Discard the 1 that is out of date')
    expect(t).toMatchObject({ stopped: 2, superseded: 1 })
  })
  it('age label boundaries', () => {
    expect(unfinishedForLabel(NOW - 61 * 60_000, NOW)).toBe('1 hour')
    expect(unfinishedForLabel(NOW - 47 * 3_600_000, NOW)).toBe('47 hours')
    expect(unfinishedForLabel(NOW - 48 * 3_600_000, NOW)).toBe('2 days')
  })
})
