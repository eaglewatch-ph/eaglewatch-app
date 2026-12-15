import { describe, it, expect } from 'vitest'
import { computeCellViolations, type CellEntryFacts } from '@/lib/dmc/cell-compliance'

// Synthetic cell on 2026-10-05 (PHT). Each test names the production failure it would catch.
const DATE = '2026-10-05'
const TODAY = '2026-10-20'
const present = (over: Partial<CellEntryFacts> = {}): CellEntryFacts => ({
  status: 'present', shift: 'DS', time_in: '06:00', time_out: '18:00', source: 'soundoff', edit_reason_code: null, ...over,
})
const run = (over: Partial<Parameters<typeof computeCellViolations>[0]> = {}) =>
  computeCellViolations({ workDate: DATE, today: TODAY, entry: present(), start: null, hasDayOffSoundoff: false, window: saved(6), ...over })
const startAt = (hhmm: string, date = DATE) => ({ submittedAt: `${date}T${hhmm}:00+08:00`, shift: null })
const saved = (startH: number) => ({ startH, source: 'explicit' as const })
const kinds = (v: { kind: string }[]) => v.map((x) => x.kind)

describe('late start (owner decision 2026-12-14: more than 15 min after the store shift start)', () => {
  it('exactly 15 minutes is not late, 16 is (a guard on the boundary must not be flagged)', () => {
    expect(kinds(run({ start: startAt('06:15') }))).not.toContain('late_start')
    const v = run({ start: startAt('06:16') })
    expect(v).toContainEqual({ kind: 'late_start', text: 'Late by 16 min (started 6:16 AM, store start 6:00 AM)' })
  })

  it('judges a night shift against its own start on the work date, never wrapping to "late by 23h"', () => {
    const ns = saved(22) // store NS starts 10 PM
    expect(run({ start: startAt('22:20'), window: ns }).find((v) => v.kind === 'late_start')?.text)
      .toBe('Late by 20 min (started 10:20 PM, store start 10:00 PM)')
    expect(run({ start: startAt('23:50'), window: ns }).find((v) => v.kind === 'late_start')?.text)
      .toContain('Late by 110 min')
    // Early (9:55 PM) is not late, and must not read as 23h55m late.
    expect(kinds(run({ start: startAt('21:55'), window: ns }))).not.toContain('late_start')
  })

  it('a derived night window starting at midnight (startH 24) still flags a 12:20 AM Start on the work date as 20 min late', () => {
    expect(run({ start: startAt('00:20'), window: saved(24) }).find((v) => v.kind === 'late_start')?.text)
      .toBe('Late by 20 min (started 12:20 AM, store start 12:00 AM)')
  })

  it('compares at whole-minute precision: 06:15:30 is not late (labels show exactly 15), 06:16:20 reads 16 min, as its labels do', () => {
    const at = (hms: string) => ({ submittedAt: `${DATE}T${hms}+08:00`, shift: null })
    expect(kinds(run({ start: at('06:15:30') }))).not.toContain('late_start')
    expect(run({ start: at('07:32:14'), window: saved(7) }).find((v) => v.kind === 'late_start')?.text)
      .toBe('Late by 32 min (started 7:32 AM, store start 7:00 AM)')
  })

  it('a Start filed after midnight against a night shift saved at 18:00 is 400 min late, and 23:55 against a saved 00:00 is early (the Non-Compliance view wraps the same way)', () => {
    expect(run({ start: startAt('00:40', '2026-10-06'), window: saved(18) }).find((v) => v.kind === 'late_start')?.text)
      .toBe('Late by 400 min (started 12:40 AM, store start 6:00 PM)')
    expect(kinds(run({ start: startAt('23:55'), window: saved(24) }))).not.toContain('late_start')
  })

  it('a Start 14 h after the shift start reads as 10 h early, not late (20:00 against a saved 06:00)', () => {
    expect(kinds(run({ start: startAt('20:00'), window: saved(6) }))).not.toContain('late_start')
  })

  it('a DERIVED window (store never saved its shift times) raises no late flag, however late the Start (a false "Late" at stores that start at their own time)', () => {
    expect(kinds(run({ start: startAt('09:30'), window: { startH: 6, source: 'derived' } }))).not.toContain('late_start')
    // The same Start against a saved window of the same hour IS late: only the source differs.
    expect(kinds(run({ start: startAt('09:30'), window: saved(6) }))).toContain('late_start')
  })

  it('no window (the store has no post on the shift) -> no late flag, not a fabricated 12 h window', () => {
    expect(kinds(run({ start: startAt('09:00'), window: null }))).not.toContain('late_start')
  })

  it('an SA-backfilled Start (noon-PHT date anchor, not a real filing time) is never late', () => {
    expect(kinds(run({ start: startAt('12:00'), window: saved(6) }))).not.toContain('late_start')
  })
})

describe('sound-off flow violations (definitions of v_dtr_noncompliance_incidents)', () => {
  it('missing_end is not raised for today (the guard may still be on duty), but is for an earlier date', () => {
    const open = present({ time_out: null })
    expect(kinds(run({ entry: open, workDate: TODAY }))).not.toContain('missing_end')
    expect(kinds(run({ entry: open }))).toContain('missing_end')
  })

  it('a DAR-sourced entry is never flagged missing start / end (its hours come from the DAR)', () => {
    expect(kinds(run({ entry: present({ source: 'dar', time_in: null }) }))).not.toContain('missing_start')
    expect(kinds(run({ entry: present({ source: 'dar', time_out: null }) }))).not.toContain('missing_end')
    expect(kinds(run({ entry: present({ time_in: null }) }))).toContain('missing_start')
  })

  it('an SA correction with reason no_soundoff_submitted is flagged; a day off with no day-off sound-off is flagged only without one', () => {
    expect(kinds(run({ entry: present({ edit_reason_code: 'no_soundoff_submitted' }) }))).toContain('sa_corrected_no_soundoff')
    const off = present({ status: 'day_off', time_in: null, time_out: null })
    expect(kinds(run({ entry: off }))).toContain('missed_day_off_soundoff')
    expect(kinds(run({ entry: off, hasDayOffSoundoff: true }))).not.toContain('missed_day_off_soundoff')
  })

  it('a clean present cell raises nothing', () => {
    expect(run({ start: startAt('06:00') })).toEqual([])
  })
})
