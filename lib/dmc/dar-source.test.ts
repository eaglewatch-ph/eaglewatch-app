import { describe, it, expect } from 'vitest'
import {
  cellSource, compareDarToSoundoff, isConflictOpen, isSessionComplete, sessionHours, spanHours,
  suggestionFor, conflictToken, buildDarBlock, type SoundoffSession, type CellFacts, type ResolutionLite,
} from './dar-source'

const sess = (o: Partial<SoundoffSession> = {}): SoundoffSession => ({
  guardId: 'g1', guardName: 'Ana Reyes', workDate: '2026-10-05', detachmentId: 'd1',
  startAt: '2026-10-05T08:00:00+08:00', endAt: '2026-10-05T20:00:00+08:00', hours: 12, isDayOff: false,
  darClaims: 1, darEntryId: 'e1', darDetachmentId: 'd1', darDrafts: 0, ...o,
})
const dar = { status: 'present', timeIn: '2026-10-05T08:00:00+08:00', timeOut: '2026-10-05T20:00:00+08:00', hours: 12 }

describe('cellSource', () => {
  it('manual wins; maps dar / soundoff / other', () => {
    expect(cellSource('dar', true)).toBe('manual')
    expect(cellSource('dar', false)).toBe('dar')
    expect(cellSource('soundoff', false)).toBe('soundoff')
    expect(cellSource('reconciled', false)).toBe('other')
  })
})

describe('sessionHours / spanHours', () => {
  it('display hours are the declared hours, else the span; spanHours is the span only', () => {
    expect(sessionHours(sess({ hours: 10 }))).toBe(10)
    expect(sessionHours(sess({ hours: null }))).toBe(12)
    expect(sessionHours(sess({ startAt: null, hours: null }))).toBeNull()
    expect(spanHours(sess({ hours: 10 }))).toBe(12)
  })
})

describe('compareDarToSoundoff — 30-minute threshold', () => {
  it('29 minutes apart agrees; 30 minutes conflicts on time out only (declared hours still 12)', () => {
    expect(compareDarToSoundoff(dar, sess({ endAt: '2026-10-05T20:29:00+08:00' })).kind).toBe('agree')
    expect(compareDarToSoundoff(dar, sess({ endAt: '2026-10-05T20:30:00+08:00' }))).toEqual({ kind: 'conflict', fields: ['time_out'] })
  })
  it('hours-only: same times, declared hours 30 min apart conflicts on hours; 29 min agrees; none declared is not compared', () => {
    expect(compareDarToSoundoff(dar, sess({ hours: 11.5 }))).toEqual({ kind: 'conflict', fields: ['hours'] })
    expect(compareDarToSoundoff(dar, sess({ hours: 11.6 })).kind).toBe('agree')
    expect(compareDarToSoundoff(dar, sess({ hours: 11.51 })).kind).toBe('agree') // 29.4 min
    // float noise: 8.2 - 7.7 is 29.999999999999947 min — exactly the 30-minute boundary, must conflict
    expect(compareDarToSoundoff({ ...dar, hours: 7.7 }, sess({ hours: 8.2 }))).toEqual({ kind: 'conflict', fields: ['hours'] })
    expect(compareDarToSoundoff(dar, sess({ hours: null, endAt: '2026-10-05T23:00:00+08:00' }))).toEqual({ kind: 'conflict', fields: ['time_out'] })
  })
  it('a 30-minute shift of both ends conflicts on both times but not hours', () => {
    expect(compareDarToSoundoff(dar, sess({ startAt: '2026-10-05T08:30:00+08:00', endAt: '2026-10-05T20:30:00+08:00' }))).toEqual({ kind: 'conflict', fields: ['time_in', 'time_out'] })
  })
  it('status differs (leave vs present, present vs day-off) is a conflict', () => {
    expect(compareDarToSoundoff({ ...dar, status: 'leave' }, sess())).toEqual({ kind: 'conflict', fields: ['status'] })
    expect(compareDarToSoundoff(dar, sess({ isDayOff: true, startAt: null, endAt: null, hours: null }))).toEqual({ kind: 'conflict', fields: ['status'] })
  })
  it('both day-off agree; a missing SOUND-OFF side is not compared; no session → no_soundoff', () => {
    expect(compareDarToSoundoff({ status: 'day_off', timeIn: null, timeOut: null, hours: 0 }, sess({ isDayOff: true, startAt: null, endAt: null, hours: null })).kind).toBe('agree')
    expect(compareDarToSoundoff(dar, sess({ endAt: null, hours: null })).kind).toBe('agree')
    expect(compareDarToSoundoff(dar, sess({ startAt: null })).kind).toBe('agree')
    expect(compareDarToSoundoff(dar, null).kind).toBe('no_soundoff')
  })
  it('a start-only DAR against a complete sound-off conflicts on time out (and symmetric for time in) — Decision 18', () => {
    expect(compareDarToSoundoff({ ...dar, timeOut: null, hours: null }, sess())).toEqual({ kind: 'conflict', fields: ['time_out'] })
    expect(compareDarToSoundoff({ ...dar, timeIn: null }, sess())).toEqual({ kind: 'conflict', fields: ['time_in'] })
    // both sides missing the out-time: nothing to compare there
    expect(compareDarToSoundoff({ ...dar, timeOut: null, hours: null }, sess({ endAt: null, hours: null })).kind).toBe('agree')
  })
})

describe('isConflictOpen', () => {
  const s = sess({ endAt: '2026-10-05T22:00:00+08:00', hours: 14 })
  const cmp = compareDarToSoundoff(dar, s)
  const res = (o: Partial<ResolutionLite> = {}): ResolutionLite => ({
    choice: 'keep_dar', resolvedAt: '2026-10-06T01:00:00Z', resolvedByName: 'Sup', note: null,
    dar: { ...dar }, soundoff: { startAt: s.startAt, endAt: '2026-10-05T14:00:00.000Z', isDayOff: false, hours: 14 }, ...o,
  })
  it('open without a resolution; closed when the latest saw the same values (any ISO spelling)', () => {
    expect(isConflictOpen(cmp, dar, s, null)).toBe(true)
    expect(isConflictOpen(cmp, dar, s, res())).toBe(false)
  })
  it('re-opens when the sound-off time or only its declared hours changed', () => {
    expect(isConflictOpen(cmp, dar, s, res({ soundoff: { startAt: s.startAt, endAt: '2026-10-05T21:00:00+08:00', isDayOff: false, hours: 14 } }))).toBe(true)
    expect(isConflictOpen(cmp, dar, s, res({ soundoff: { startAt: s.startAt, endAt: '2026-10-05T14:00:00.000Z', isDayOff: false, hours: 13 } }))).toBe(true)
  })
  it('agreeing values are never open', () => expect(isConflictOpen({ kind: 'agree' }, dar, sess(), null)).toBe(false))
})

describe('suggestionFor / isSessionComplete / conflictToken', () => {
  it('labels complete / day-off / start-only', () => {
    expect(suggestionFor(sess())).toMatchObject({ label: '≈12.0', complete: true })
    expect(suggestionFor(sess({ isDayOff: true, startAt: null, endAt: null, hours: null }))).toMatchObject({ label: 'D', complete: true })
    expect(suggestionFor(sess({ endAt: null, hours: null }))).toMatchObject({ label: 'in', complete: false })
    expect(isSessionComplete(sess({ endAt: null }))).toBe(false)
    expect(suggestionFor(sess({ startAt: null, endAt: '2026-10-05T20:00:00+08:00', hours: null }))).toMatchObject({ label: 'out', complete: false })
    // no times and not a day off: neutral, never an epoch-formatted "out"
    const none = suggestionFor(sess({ startAt: null, endAt: null, hours: null }))
    expect(none).toMatchObject({ label: '?', complete: false })
    expect(none.title).not.toMatch(/1970|12:00 AM|8:00 AM/)
  })
  it('token carries the raw cell updated_at string and the declared hours', () => {
    expect(conflictToken('2026-10-05T12:00:00.123456+00:00', sess({ hours: 11.5 }))).toEqual({
      cell_updated_at: '2026-10-05T12:00:00.123456+00:00', start_at: sess().startAt, end_at: sess().endAt, is_day_off: false, hours: 11.5 })
  })
})

describe('buildDarBlock', () => {
  const dates = ['2026-10-04', '2026-10-05', '2026-10-06']
  const cell = (o: Partial<CellFacts> = {}): CellFacts => ({ source: 'dar', edited: false, status: 'present',
    timeIn: dar.timeIn, timeOut: dar.timeOut, hours: 12, updatedAt: 'u1', ...o })
  const base = { detachmentId: 'd1', ownsFrom: '2026-10-05', ownedDates: new Set(['2026-10-05', '2026-10-06']),
    amendableDates: new Set(['2026-10-05', '2026-10-06']), dates, today: '2026-10-06', resolutions: new Map() }
  const late = (d: string, o: Partial<SoundoffSession> = {}) => sess({ workDate: d, startAt: `${d}T08:00:00+08:00`, endAt: `${d}T23:00:00+08:00`, hours: 15, ...o })

  it('returns null when no date in range is owned', () => {
    expect(buildDarBlock({ ...base, ownedDates: new Set(), cells: new Map(), sessions: [] }).block).toBeNull()
  })
  it('conflicts only on owned dates, only for DAR cells with exactly one claim at this site, never on hand-edited cells', () => {
    const cells = new Map([['g1', new Map([
      ['2026-10-04', cell({ source: 'soundoff' })], ['2026-10-05', cell()], ['2026-10-06', cell({ edited: true })],
    ])]])
    const { conflicts } = buildDarBlock({ ...base, cells, sessions: [late('2026-10-04'), late('2026-10-05'), late('2026-10-06')] })
    expect([...conflicts.keys()]).toEqual(['g1|2026-10-05'])
    expect(conflicts.get('g1|2026-10-05')).toMatchObject({ open: true, blocked: null, darEntryId: 'e1', fields: ['time_out', 'hours'] })
  })
  it('two DAR claims → a blocked view, not a resolvable one', () => {
    const cells = new Map([['g1', new Map([['2026-10-05', cell()]])]])
    const { conflicts } = buildDarBlock({ ...base, cells, sessions: [late('2026-10-05', { darClaims: 2, darEntryId: null, darDetachmentId: null })] })
    expect(conflicts.get('g1|2026-10-05')).toMatchObject({ open: true, blocked: 'multiple_dar_entries', darEntryId: null })
    expect(buildDarBlock({ ...base, cells, sessions: [late('2026-10-05', { darClaims: 2, darEntryId: null, darDetachmentId: null })] }).block!.duplicates).toEqual([])
  })
  it('two DAR claims and the only cell moved to the OTHER site (no local cell) → block-level duplicate, not silence (Decision 19)', () => {
    // Sound-offs at d1 (this site), claims at d1 + d2, the single dtr cell now lives at d2,
    // so this block has no cell for g1 on that date.
    const { block, conflicts } = buildDarBlock({ ...base, cells: new Map([['g1', new Map()]]),
      sessions: [late('2026-10-05', { darClaims: 2, darEntryId: null, darDetachmentId: null })] })
    expect(conflicts.size).toBe(0)
    expect(block!.duplicates).toEqual([{ guardId: 'g1', guardName: 'Ana Reyes', date: '2026-10-05' }])
    expect(block!.missing).toEqual([])
  })
  it('two DAR claims on a hand-edited or sound-off local cell → also a block-level duplicate', () => {
    const cells = new Map([['g1', new Map([['2026-10-05', cell({ edited: true })], ['2026-10-06', cell({ source: 'soundoff' })]])]])
    const { block, conflicts } = buildDarBlock({ ...base, cells, sessions: [
      late('2026-10-05', { darClaims: 2, darEntryId: null, darDetachmentId: null }),
      late('2026-10-06', { darClaims: 3, darEntryId: null, darDetachmentId: null }),
    ] })
    expect(conflicts.size).toBe(0)
    expect(block!.duplicates.map((d) => d.date)).toEqual(['2026-10-05', '2026-10-06'])
  })
  it('no claim → listed as missing (draft flagged), suggested only when the grid guard has no cell; a stray sound-off cell is NOT a conflict', () => {
    const cells = new Map([['g1', new Map([['2026-10-05', cell({ source: 'soundoff' })]])]])
    const { block, conflicts } = buildDarBlock({ ...base, cells, sessions: [
      late('2026-10-05', { darClaims: 0, darEntryId: null, darDetachmentId: null }),
      sess({ workDate: '2026-10-06', darClaims: 0, darEntryId: null, darDetachmentId: null, darDrafts: 1 }),
      sess({ guardId: 'g9', guardName: 'Off Grid', workDate: '2026-10-06', darClaims: 0, darEntryId: null, darDetachmentId: null }),
    ] })
    expect(conflicts.size).toBe(0)
    expect(block!.suggestions.g1).toEqual({ '2026-10-06': expect.objectContaining({ label: '≈12.0' }) })
    expect(block!.suggestions.g9).toBeUndefined()
    expect(block!.missing).toEqual([
      { guardId: 'g1', guardName: 'Ana Reyes', dates: [{ date: '2026-10-05', draft: false }, { date: '2026-10-06', draft: true }] },
      { guardId: 'g9', guardName: 'Off Grid', dates: [{ date: '2026-10-06', draft: false }] },
    ])
  })
  it('a day-off sound-off with no DAR entry is not "missing" (it claims no attendance) but still gets the faded D suggestion on an empty grid cell', () => {
    const off = sess({ guardId: 'g9', guardName: 'Off Grid', workDate: '2026-10-06', isDayOff: true, startAt: null, endAt: null, hours: null,
      darClaims: 0, darEntryId: null, darDetachmentId: null })
    const { block } = buildDarBlock({ ...base, cells: new Map([['g9', new Map()]]), sessions: [off] })
    expect(block!.missing).toEqual([])
    expect(block!.suggestions.g9).toEqual({ '2026-10-06': expect.objectContaining({ label: 'D', complete: true }) })
  })
  it('a guard with a day-off AND a worked-day sound-off lacking a DAR is listed for the worked day only', () => {
    const off = sess({ workDate: '2026-10-05', isDayOff: true, startAt: null, endAt: null, hours: null, darClaims: 0, darEntryId: null, darDetachmentId: null })
    const { block } = buildDarBlock({ ...base, cells: new Map(), sessions: [off, late('2026-10-06', { darClaims: 0, darEntryId: null, darDetachmentId: null })] })
    expect(block!.missing).toEqual([{ guardId: 'g1', guardName: 'Ana Reyes', dates: [{ date: '2026-10-06', draft: false }] }])
  })
  it('a claim at ANOTHER site is neither missing nor a conflict here (even with a DAR cell that would otherwise conflict)', () => {
    // A DAR-sourced cell + a sound-off 3h later than the DAR: with the site check
    // removed this IS a conflict, so the test bites (Codex recheck).
    const cells = new Map([['g1', new Map([['2026-10-05', cell()]])]])
    const { block, conflicts } = buildDarBlock({ ...base, cells, sessions: [late('2026-10-05', { darDetachmentId: 'd2', darEntryId: 'e-other' })] })
    expect(conflicts.size).toBe(0)
    expect(block!.missing).toEqual([])
    // Control: the same inputs claimed at THIS site do conflict.
    expect(buildDarBlock({ ...base, cells, sessions: [late('2026-10-05')] }).conflicts.size).toBe(1)
  })
  it('a switch-over-day cell written by a sound-off (dtr_source_conflicts from=to=soundoff) is not treated as a DAR cell: no conflict, no duplicate, not missing', () => {
    // The sound-off was refused against a cell a morning sound-off wrote on a DAR-owned date;
    // this helper only sees the grid cell (source soundoff) + the session, so it hangs nothing on it.
    const cells = new Map([['g1', new Map([['2026-10-05', cell({ source: 'soundoff' })]])]])
    const r = buildDarBlock({ ...base, cells, sessions: [late('2026-10-05')] })
    expect(r.conflicts.size).toBe(0)
    expect(r.block!.missing).toEqual([])
    expect(r.block!.duplicates).toEqual([])
    // a second DAR claim on that same sound-off cell goes to block-level duplicates, never a resolvable view
    const dup = buildDarBlock({ ...base, cells, sessions: [late('2026-10-05', { darClaims: 2, darEntryId: null, darDetachmentId: null })] })
    expect(dup.conflicts.size).toBe(0)
    expect(dup.block!.duplicates).toEqual([{ guardId: 'g1', guardName: 'Ana Reyes', date: '2026-10-05' }])
  })
  it('a night shift ending the next morning matches its start day', () => {
    const cells = new Map([['g1', new Map([['2026-10-05', cell({ timeIn: '2026-10-05T20:00:00+08:00', timeOut: '2026-10-06T08:00:00+08:00' })]])]])
    const r = buildDarBlock({ ...base, cells, sessions: [sess({ startAt: '2026-10-05T20:00:00+08:00', endAt: '2026-10-06T08:10:00+08:00', hours: 12 })] })
    expect(r.conflicts.size).toBe(0)
    expect(r.block!.missing).toEqual([])
    // control: the same cell with the end sound-off 30 min later DOES conflict (so the lookup above really found the cell)
    const c = buildDarBlock({ ...base, cells, sessions: [sess({ startAt: '2026-10-05T20:00:00+08:00', endAt: '2026-10-06T08:30:00+08:00', hours: 12 })] })
    expect(c.conflicts.get('g1|2026-10-05')).toMatchObject({ fields: ['time_out'] })
  })
  it('sessions on an owned date OUTSIDE the requested range produce nothing', () => {
    const r = buildDarBlock({ ...base, ownedDates: new Set(['2026-10-05', '2026-10-09']), cells: new Map([['g1', new Map()]]),
      sessions: [late('2026-10-09', { darClaims: 0, darEntryId: null, darDetachmentId: null }), late('2026-10-09', { guardId: 'g2', darClaims: 2, darEntryId: null, darDetachmentId: null })] })
    expect(r.block!.missing).toEqual([])
    expect(r.block!.duplicates).toEqual([])
    expect(r.block!.suggestions).toEqual({})
    expect(r.conflicts.size).toBe(0)
  })
  it('openDate does not depend on the order of the dates list', () => {
    const wide = { ...base, dates: ['2026-10-07', '2026-10-03', '2026-10-06', '2026-10-04', '2026-10-05'],
      ownedDates: new Set(['2026-10-03', '2026-10-04', '2026-10-05', '2026-10-06', '2026-10-07']), today: '2026-10-05', cells: new Map(), sessions: [] }
    expect(buildDarBlock({ ...wide, amendableDates: new Set(['2026-10-03', '2026-10-04', '2026-10-07']) }).block!.openDate).toBe('2026-10-04')
    expect(buildDarBlock({ ...wide, amendableDates: new Set(['2026-10-07', '2026-10-06']) }).block!.openDate).toBe('2026-10-06')
  })
  it('ownedDates / canAmendDates serialise as records; openDate respects amend capability', () => {
    const r = buildDarBlock({ ...base, amendableDates: new Set(['2026-10-05']), cells: new Map(), sessions: [] })
    expect(r.block!.ownedDates).toEqual({ '2026-10-05': true, '2026-10-06': true })
    expect(r.block!.canAmendDates).toEqual({ '2026-10-05': true })
    expect(r.block!.openDate).toBe('2026-10-05')
    expect(buildDarBlock({ ...base, amendableDates: new Set(), cells: new Map(), sessions: [] }).block!.openDate).toBeNull()
  })
  it('openDate: today when amendable; else the latest earlier amendable date (even when a later one exists); else the earliest later one', () => {
    const wide = { ...base, dates: ['2026-10-03', '2026-10-04', '2026-10-05', '2026-10-06', '2026-10-07'],
      ownedDates: new Set(['2026-10-03', '2026-10-04', '2026-10-05', '2026-10-06', '2026-10-07']), today: '2026-10-05',
      cells: new Map(), sessions: [] }
    expect(buildDarBlock({ ...wide, amendableDates: new Set(['2026-10-03', '2026-10-05', '2026-10-07']) }).block!.openDate).toBe('2026-10-05')
    expect(buildDarBlock({ ...wide, amendableDates: new Set(['2026-10-03', '2026-10-04', '2026-10-07']) }).block!.openDate).toBe('2026-10-04')
    expect(buildDarBlock({ ...wide, amendableDates: new Set(['2026-10-06', '2026-10-07']) }).block!.openDate).toBe('2026-10-06')
  })
})
