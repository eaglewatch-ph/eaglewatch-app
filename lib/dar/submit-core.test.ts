// lib/dar/submit-core.test.ts
import { describe, it, expect } from 'vitest'
import { buildRows, type DarRowInput } from './submit-core'

const SIGNED_AT = '2026-09-03T01:23:45.000Z'

function row(over: Partial<DarRowInput> = {}): DarRowInput {
  return {
    post_id: 'p1',
    shift: 'DS',
    guard_id: 'g1',
    status_code: 'present',
    time_in: null,
    time_out: null,
    unmanned_reason: null,
    photo_urls: [],
    notes: null,
    ...over,
  }
}

const base = { detachmentId: 'd1', workDate: '2026-09-01', handover: [] as { shift: 'DS' | 'NS'; notes: string }[] }

describe('buildRows', () => {
  it('stamps every row with the SAME signed_at', () => {
    const out = buildRows(
      { ...base, rows: [row(), row({ post_id: 'p2' })] },
      'submitted', 'emp-1', new Map(), false, SIGNED_AT,
    )
    expect(out.map(r => r.signed_at)).toEqual([SIGNED_AT, SIGNED_AT])
  })

  it('leaves a draft unsigned', () => {
    const out = buildRows({ ...base, rows: [row()] }, 'draft', 'emp-1', new Map(), true, SIGNED_AT)
    expect(out[0].signed_at).toBeNull()
    expect(out[0].signed_by_supervisor_id).toBeNull()
    expect(out[0].draft_or_submitted).toBe('draft')
    expect(out[0].is_late).toBe(false)
    expect(out[0].late_reason).toBeNull()
  })

  it('keeps unmanned_reason only for unmanned rows on a submit', () => {
    const out = buildRows(
      { ...base, rows: [row({ guard_id: null, unmanned_reason: 'no reliever' }), row({ unmanned_reason: 'ignored' })] },
      'submitted', 'emp-1', new Map(), false, SIGNED_AT,
    )
    expect(out[0].unmanned_reason).toBe('no reliever')
    expect(out[1].unmanned_reason).toBeNull()
  })

  it('drops unmanned_reason entirely on a draft', () => {
    const out = buildRows(
      { ...base, rows: [row({ guard_id: null, unmanned_reason: 'no reliever' })] },
      'draft', null, new Map(), false, SIGNED_AT,
    )
    expect(out[0].unmanned_reason).toBeNull()
  })

  it('applies the late flag + reason to EVERY row of a late submit', () => {
    const out = buildRows(
      { ...base, rows: [row(), row({ post_id: 'p2' })], lateReason: 'brownout' },
      'submitted', 'emp-1', new Map(), true, SIGNED_AT,
    )
    expect(out.every(r => r.is_late === true)).toBe(true)
    expect(out.every(r => r.late_reason === 'brownout')).toBe(true)
  })

  it('never records a late_reason when the server says not late', () => {
    const out = buildRows(
      { ...base, rows: [row()], lateReason: 'forged' },
      'submitted', 'emp-1', new Map(), false, SIGNED_AT,
    )
    expect(out[0].is_late).toBe(false)
    expect(out[0].late_reason).toBeNull()
  })

  it('snapshots the post name when the map has it', () => {
    const out = buildRows(
      { ...base, rows: [row(), row({ post_id: 'unknown' })] },
      'submitted', 'emp-1', new Map([['p1', 'Main Lobby']]), false, SIGNED_AT,
    )
    expect(out[0].post_name_at_submit).toBe('Main Lobby')
    expect(out[1].post_name_at_submit).toBeNull()
  })

  // A real production path, not a hypothetical: signed_by_supervisor_id FKs to
  // employees(id), and an admin who is not also an employee resolves to null.
  // The row must still be a genuine submission — signed_at set and
  // draft_or_submitted flipped — because the DTR trigger keys on the latter.
  // Nulling the whole signature block here would silently keep the day out of
  // payroll.
  it('still signs the submission when the signer has no employee row', () => {
    const out = buildRows({ ...base, rows: [row()] }, 'submitted', null, new Map(), false, SIGNED_AT)
    expect(out[0].signed_by_supervisor_id).toBeNull()
    expect(out[0].signed_at).toBe(SIGNED_AT)
    expect(out[0].draft_or_submitted).toBe('submitted')
  })
})

// 2026-09-11 regression. `buildRoster` pre-fills time_in/time_out from the
// post's window, and `detachments.duty_*` are `time` columns, so an untouched
// cell carries a bare 'HH:MM'. That reached the timestamptz column verbatim and
// Postgres rejected the whole submit with 22007 — a supervisor at any site with
// duty windows configured could not file a DAR at all. Normalising in buildRows
// covers every write path, because saveDARDraft, submitDAR and submitDarForDate
// all shape their payload here.
describe('buildRows — schedule pre-fill normalisation', () => {
  it('anchors a bare HH:MM pre-fill to the work date as PHT', () => {
    const out = buildRows(
      { ...base, rows: [row({ time_in: '07:00', time_out: '19:00' })] },
      'submitted', 'emp-1', new Map(), false, SIGNED_AT,
    )
    expect(out[0].time_in).toBe('2026-09-01T07:00:00+08:00')
    expect(out[0].time_out).toBe('2026-09-01T19:00:00+08:00')
  })

  it("truncates Postgres' HH:MM:SS time rendering", () => {
    const out = buildRows(
      { ...base, rows: [row({ time_in: '07:00:00' })] },
      'submitted', 'emp-1', new Map(), false, SIGNED_AT,
    )
    expect(out[0].time_in).toBe('2026-09-01T07:00:00+08:00')
  })

  it('passes an already-ISO instant through untouched (idempotent)', () => {
    const iso = '2026-09-01T00:15:00.000Z'
    const out = buildRows(
      { ...base, rows: [row({ time_in: iso })] },
      'submitted', 'emp-1', new Map(), false, SIGNED_AT,
    )
    expect(out[0].time_in).toBe(iso)
  })

  it('leaves null null — the submit gate, not this function, decides what that means', () => {
    const out = buildRows(
      { ...base, rows: [row({ time_in: null, time_out: null })] },
      'submitted', 'emp-1', new Map(), false, SIGNED_AT,
    )
    expect(out[0].time_in).toBeNull()
    expect(out[0].time_out).toBeNull()
  })

  it('normalises on the draft path too — saveDARDraft shares this builder', () => {
    const out = buildRows(
      { ...base, rows: [row({ time_in: '06:30' })] },
      'draft', null, new Map(), false, SIGNED_AT,
    )
    expect(out[0].time_in).toBe('2026-09-01T06:30:00+08:00')
  })
})

describe('buildRows — night-shift pre-fill rolls the end to the next day', () => {
  it('turns 19:00 -> 07:00 into a positive 12-hour span', () => {
    const out = buildRows(
      { ...base, rows: [row({ shift: 'NS', time_in: '19:00', time_out: '07:00' })] },
      'submitted', 'emp-1', new Map(), false, SIGNED_AT,
    )
    expect(out[0].time_in).toBe('2026-09-01T19:00:00+08:00')
    expect(out[0].time_out).toBe('2026-09-02T07:00:00+08:00')
    const hours = (new Date(out[0].time_out!).getTime() - new Date(out[0].time_in!).getTime()) / 3600000
    expect(hours).toBe(12)
  })
})
