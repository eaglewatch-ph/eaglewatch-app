import { describe, it, expect } from 'vitest'
import golden from '../../../fixtures/sa-corrections/golden.json'
import { validateProposal, hypotheticalRows, engineSoundoffs, windowTimestamps, soundoffImageMs, KINDS_FOR_OPEN, REASON_MAX } from '@/lib/sa-payroll/corrections/rules'
import type { CorrectionKind, CorrectionProposal, OpenKind, SoundoffRow } from '@/lib/sa-payroll/corrections/types'

const SA = 'sa-1'
const row = (id: string, at: string, type: 'start' | 'end' | 'day_off' = 'start', over: Partial<SoundoffRow> = {}): SoundoffRow => ({
  id, sa_id: SA, submitted_at: at, type, status: type === 'day_off' ? 'day_off' : 'on_duty', shift: type === 'day_off' ? null : 'DS', deleted_at: null, ...over,
})
const NOW = Date.parse('2026-05-20T00:00:00Z')
const base = { onDutyNow: false, nowMs: NOW }
const prop = (kind: CorrectionKind, proposedAt: string | null, reason = 'forgot to tap End', over: Partial<CorrectionProposal> = {}): CorrectionProposal =>
  ({ saId: SA, soundoffId: 's1', kind, proposedAt, reason, ...over })

describe('validateProposal', () => {
  const start = row('s1', '2026-05-06T00:10:00Z') // 8:10 AM PHT
  const end = row('e1', '2026-05-06T10:00:00Z', 'end')
  const onStart = (p: CorrectionProposal, extra: Partial<Parameters<typeof validateProposal>[0]> = {}) =>
    validateProposal({ ...base, proposal: p, target: start, rows: [start], openKind: 'unpaired_start', ...extra })
  const onEnd = (p: CorrectionProposal, extra: Partial<Parameters<typeof validateProposal>[0]> = {}) =>
    validateProposal({ ...base, proposal: { ...p, soundoffId: 'e1' }, target: end, rows: [end], openKind: 'orphan_end', ...extra })

  it('a plain valid add_end passes', () => {
    expect(onStart(prop('add_end', '2026-05-06T10:00:00Z'))).toEqual({ ok: true })
  })
  it('add_end must be strictly after the Start', () => {
    expect(onStart(prop('add_end', '2026-05-06T00:10:00Z'))).toMatchObject({ ok: false, code: 'end_not_after_start' })
    expect(onStart(prop('add_end', '2026-05-05T23:00:00Z'))).toMatchObject({ code: 'end_not_after_start' })
    expect(onStart(prop('add_end', '2026-05-06T00:10:00.001Z'))).toEqual({ ok: true })
  })
  it('add_end more than 24h after the Start is refused (it could never pair)', () => {
    expect(onStart(prop('add_end', '2026-05-07T00:10:00.001Z'))).toMatchObject({ code: 'gap_too_long' })
  })
  it('add_end exactly 24h after is allowed (engine: ev.t - open.t <= 24h)', () => {
    expect(onStart(prop('add_end', '2026-05-07T00:10:00Z'))).toEqual({ ok: true })
  })
  it('add_start must be strictly before the End', () => {
    expect(onEnd(prop('add_start', '2026-05-06T10:00:00Z'))).toMatchObject({ code: 'start_not_before_end' })
    expect(onEnd(prop('add_start', '2026-05-06T11:00:00Z'))).toMatchObject({ code: 'start_not_before_end' })
    expect(onEnd(prop('add_start', '2026-05-06T09:59:59.999Z'))).toEqual({ ok: true })
  })
  it('add_start more than 24h before the End is refused; exactly 24h is allowed', () => {
    expect(onEnd(prop('add_start', '2026-05-05T09:59:59.999Z'))).toMatchObject({ code: 'gap_too_long' })
    expect(onEnd(prop('add_start', '2026-05-05T10:00:00Z'))).toEqual({ ok: true })
  })
  it('correct_time: within 48h of the original (inclusive), not unchanged, not in the future', () => {
    expect(onStart(prop('correct_time', '2026-05-06T00:10:00Z'))).toMatchObject({ code: 'time_unchanged' })
    expect(onStart(prop('correct_time', '2026-05-08T00:10:00.001Z'))).toMatchObject({ code: 'time_out_of_range' })
    expect(onStart(prop('correct_time', '2026-05-04T00:09:59.999Z'))).toMatchObject({ code: 'time_out_of_range' })
    expect(onStart(prop('correct_time', '2026-05-08T00:10:00Z'))).toEqual({ ok: true })
    expect(onStart(prop('correct_time', '2026-05-04T00:10:00Z'))).toEqual({ ok: true })
    expect(onStart(prop('correct_time', '2026-05-20T00:00:00.001Z'), { nowMs: NOW })).toMatchObject({ code: 'time_in_future' })
  })
  it('the future check runs for every time kind, and exactly "now" is allowed', () => {
    const t = row('s1', '2026-05-19T00:00:00Z')
    const run = (at: string) => validateProposal({ ...base, proposal: prop('add_end', at), target: t, rows: [t], openKind: 'unpaired_start' })
    expect(run('2026-05-20T00:00:00.001Z')).toMatchObject({ code: 'time_in_future' })
    expect(run('2026-05-20T00:00:00Z')).toEqual({ ok: true })
  })
  it('time clash: another live sound-off of this SA at exactly proposed_at', () => {
    const other = row('s2', '2026-05-06T10:00:00Z', 'end')
    expect(onStart(prop('add_end', '2026-05-06T10:00:00Z'), { rows: [start, other] })).toMatchObject({ code: 'time_clash' })
    expect(onStart(prop('add_end', '2026-05-06T10:00:00.001Z'), { rows: [start, other] })).toEqual({ ok: true })
  })
  it('a clash with another SA\'s sound-off does not count', () => {
    const other = row('s2', '2026-05-06T10:00:00Z', 'end', { sa_id: 'sa-2' })
    expect(onStart(prop('add_end', '2026-05-06T10:00:00Z'), { rows: [start, other] })).toEqual({ ok: true })
  })
  it('a soft-deleted sound-off at that instant is not a clash', () => {
    const gone = row('s2', '2026-05-06T10:00:00Z', 'end', { deleted_at: '2026-05-07T00:00:00Z' })
    expect(onStart(prop('add_end', '2026-05-06T10:00:00Z'), { rows: [start, gone] })).toEqual({ ok: true })
  })
  it('correct_time clashes with a different row at the new instant, and not with anything else', () => {
    const other = row('s2', '2026-05-06T02:00:00Z', 'end')
    expect(onStart(prop('correct_time', '2026-05-06T02:00:00Z'), { rows: [start, other] })).toMatchObject({ code: 'time_clash' })
    // the target sits in rows at its own old instant; moving to a free instant is fine
    expect(onStart(prop('correct_time', '2026-05-06T03:00:00Z'), { rows: [start, other] })).toEqual({ ok: true })
  })
  it('kind must match the open-duty kind: add_end on an orphan End, add_start / mark_day_off on the wrong side', () => {
    expect(onEnd(prop('add_end', '2026-05-06T11:00:00Z'))).toMatchObject({ code: 'kind_not_offered' })
    expect(onEnd(prop('mark_day_off', null))).toMatchObject({ code: 'kind_not_offered' })
    expect(onStart(prop('add_start', '2026-05-05T23:00:00Z'))).toMatchObject({ code: 'kind_not_offered' })
  })
  it('KINDS_FOR_OPEN is the spec table', () => {
    expect([...KINDS_FOR_OPEN.unpaired_start].sort()).toEqual(['add_end', 'correct_time', 'mark_day_off', 'trash'])
    expect([...KINDS_FOR_OPEN.orphan_end].sort()).toEqual(['add_start', 'correct_time', 'trash'])
  })
  it('not an open duty any more -> not_open', () => {
    expect(onStart(prop('add_end', '2026-05-06T10:00:00Z'), { openKind: null })).toMatchObject({ code: 'not_open' })
  })
  it('on duty now: add_end refused with on_duty_now, trash still allowed', () => {
    expect(onStart(prop('add_end', '2026-05-06T04:00:00Z'), { onDutyNow: true })).toMatchObject({ code: 'on_duty_now' })
    expect(onStart(prop('trash', null), { onDutyNow: true })).toEqual({ ok: true })
    expect(onStart(prop('add_end', '2026-05-06T04:00:00Z'), { onDutyNow: false })).toEqual({ ok: true })
  })
  it('reason: blank and >500 chars refused; whitespace-only is blank; exactly 500 is fine; trimmed length counts', () => {
    expect(onStart(prop('trash', null, ''))).toMatchObject({ code: 'reason_required' })
    expect(onStart(prop('trash', null, '   \n\t '))).toMatchObject({ code: 'reason_required' })
    expect(onStart(prop('trash', null, 'x'.repeat(REASON_MAX + 1)))).toMatchObject({ code: 'reason_too_long' })
    expect(onStart(prop('trash', null, 'x'.repeat(REASON_MAX)))).toEqual({ ok: true })
    expect(onStart(prop('trash', null, `  ${'x'.repeat(REASON_MAX)}  `))).toEqual({ ok: true })
  })
  it('time kinds require proposedAt; mark_day_off/trash forbid it', () => {
    for (const k of ['correct_time', 'add_end'] as const) expect(onStart(prop(k, null))).toMatchObject({ code: 'time_required' })
    expect(onEnd(prop('add_start', null))).toMatchObject({ code: 'time_required' })
    expect(onStart(prop('mark_day_off', '2026-05-06T00:10:00Z'))).toMatchObject({ code: 'time_not_allowed' })
    expect(onStart(prop('trash', '2026-05-06T00:10:00Z'))).toMatchObject({ code: 'time_not_allowed' })
    expect(onStart(prop('mark_day_off', null))).toEqual({ ok: true })
    expect(onStart(prop('add_end', 'not a date'))).toMatchObject({ code: 'time_required' })
  })
  it('target of another SA -> wrong_sa; missing or deleted -> target_missing', () => {
    expect(onStart(prop('trash', null), { target: row('s1', '2026-05-06T00:10:00Z', 'start', { sa_id: 'sa-2' }) })).toMatchObject({ code: 'wrong_sa' })
    expect(onStart(prop('trash', null), { target: null })).toMatchObject({ code: 'target_missing' })
    expect(onStart(prop('trash', null), { target: row('s1', '2026-05-06T00:10:00Z', 'start', { deleted_at: '2026-05-07T00:00:00Z' }) })).toMatchObject({ code: 'target_missing' })
  })
  it('first failure wins: reason is checked before the target, the target before the open kind', () => {
    expect(onStart(prop('trash', null, ''), { target: null, openKind: null })).toMatchObject({ code: 'reason_required' })
    expect(onStart(prop('trash', null), { target: null, openKind: null })).toMatchObject({ code: 'target_missing' })
    expect(onStart(prop('trash', null), { openKind: null })).toMatchObject({ code: 'not_open' })
  })
  it('every refusal carries a non-empty message', () => {
    const r = onStart(prop('trash', null, ''))
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.message.length).toBeGreaterThan(0)
  })
  it('every kind passes for the open kind that offers it', () => {
    const cases: [OpenKind, CorrectionKind, string | null][] = [
      ['unpaired_start', 'correct_time', '2026-05-06T01:00:00Z'], ['unpaired_start', 'add_end', '2026-05-06T09:00:00Z'],
      ['unpaired_start', 'mark_day_off', null], ['unpaired_start', 'trash', null],
      ['orphan_end', 'correct_time', '2026-05-06T09:00:00Z'], ['orphan_end', 'add_start', '2026-05-06T01:00:00Z'], ['orphan_end', 'trash', null],
    ]
    for (const [open, kind, at] of cases) {
      const t = open === 'unpaired_start' ? start : end
      expect(validateProposal({ ...base, proposal: prop(kind, at, 'r', { soundoffId: t.id }), target: t, rows: [t], openKind: open }), `${open}/${kind}`).toEqual({ ok: true })
    }
  })
})

describe('engineSoundoffs', () => {
  it('drops deleted rows and keeps everything else, in order (normalizeSoundoffRows has no deleted_at, so this is the only place a trashed row can leave the engine input)', () => {
    const rows = [row('a', '2026-05-06T00:00:00Z'), row('b', '2026-05-06T01:00:00Z', 'start', { deleted_at: '2026-05-07T00:00:00Z' }), row('c', '2026-05-06T02:00:00Z', 'end')]
    expect(engineSoundoffs(rows).map((r) => r.id)).toEqual(['a', 'c'])
  })
  it('returns a new array and does not mutate its input', () => {
    const rows = [row('a', '2026-05-06T00:00:00Z'), row('b', '2026-05-06T01:00:00Z', 'start', { deleted_at: 'x' })]
    const out = engineSoundoffs(rows)
    expect(out).not.toBe(rows)
    expect(rows).toHaveLength(2)
  })
})

describe('hypotheticalRows', () => {
  const NEW = { newId: 'new-1', nowIso: '2026-05-20T00:00:00.000Z' }
  const start = row('s1', '2026-05-06T00:10:00.000Z', 'start', { shift: 'NS' })
  const end = row('e1', '2026-05-06T10:00:00.000Z', 'end')
  const rows = [start, end]

  it('correct_time moves the target only and keeps one row each', () => {
    const out = hypotheticalRows(rows, prop('correct_time', '2026-05-06T00:40:00.000Z'), NEW)
    expect(out.map((r) => [r.id, r.submitted_at])).toEqual([['s1', '2026-05-06T00:40:00.000Z'], ['e1', '2026-05-06T10:00:00.000Z']])
  })
  it('add_end appends an on-duty End with the Start\'s shift, the SA and the new id', () => {
    const out = hypotheticalRows([start], prop('add_end', '2026-05-06T09:00:00.000Z'), NEW)
    expect(out).toHaveLength(2)
    expect(out[1]).toMatchObject({ id: 'new-1', sa_id: SA, submitted_at: '2026-05-06T09:00:00.000Z', type: 'end', status: 'on_duty', shift: 'NS', deleted_at: null })
    expect(out[0]).toEqual(start)
  })
  it('add_start appends an on-duty Start likewise', () => {
    const out = hypotheticalRows([end], prop('add_start', '2026-05-06T01:00:00.000Z', 'r', { soundoffId: 'e1' }), NEW)
    expect(out[1]).toMatchObject({ id: 'new-1', sa_id: SA, submitted_at: '2026-05-06T01:00:00.000Z', type: 'start', status: 'on_duty', shift: 'DS', deleted_at: null })
  })
  it('mark_day_off -> type day_off, status day_off, shift null, same instant', () => {
    const out = hypotheticalRows(rows, prop('mark_day_off', null), NEW)
    expect(out[0]).toMatchObject({ id: 's1', type: 'day_off', status: 'day_off', shift: null, submitted_at: start.submitted_at })
    expect(out[1]).toEqual(end)
  })
  it('trash KEEPS the row in the array with deleted_at set, and engineSoundoffs then drops it', () => {
    const out = hypotheticalRows(rows, prop('trash', null), NEW)
    expect(out.map((r) => r.id)).toEqual(['s1', 'e1'])
    expect(out[0].deleted_at).toBe(NEW.nowIso)
    expect(engineSoundoffs(out).map((r) => r.id)).toEqual(['e1'])
  })
  it('never mutates its input', () => {
    const copy = JSON.parse(JSON.stringify(rows))
    for (const [k, at] of [['correct_time', '2026-05-06T00:40:00.000Z'], ['add_end', '2026-05-06T09:00:00.000Z'], ['mark_day_off', null], ['trash', null]] as const) {
      hypotheticalRows(rows, prop(k, at), NEW)
      expect(rows).toEqual(copy)
    }
  })
  it('a correct_time that moves a row across a window boundary still returns ONE row (no duplicate, no loss)', () => {
    const r = row('s1', '2026-05-15T15:00:00.000Z')
    const out = hypotheticalRows([r, end], prop('correct_time', '2026-05-15T17:00:00.000Z'), NEW)
    expect(out).toHaveLength(2)
    expect(out.filter((x) => x.id === 's1')).toHaveLength(1)
    expect(out[0].submitted_at).toBe('2026-05-15T17:00:00.000Z')
  })
  it('keeps the caller\'s extra fields on every row (generic over T)', () => {
    const rich = [{ ...start, note: 'keep me' }]
    const out = hypotheticalRows(rich, prop('correct_time', '2026-05-06T00:40:00.000Z'), NEW)
    expect(out[0].note).toBe('keep me')
  })
  it('throws when the target is not in the rows, or a time kind has no time (validateProposal runs first)', () => {
    expect(() => hypotheticalRows([end], prop('trash', null), NEW)).toThrow()
    expect(() => hypotheticalRows(rows, prop('add_end', null), NEW)).toThrow()
  })
})

describe('soundoffImageMs', () => {
  it('normalises the instant to ms-precision ISO Z and reduces deleted_at to a flag', () => {
    expect(soundoffImageMs(row('s1', '2026-05-06T00:10:00.123456+00:00', 'start', { deleted_at: '2026-05-07T00:00:00Z' })))
      .toEqual({ id: 's1', submitted_at: '2026-05-06T00:10:00.123Z', type: 'start', status: 'on_duty', shift: 'DS', deleted: true })
    expect(soundoffImageMs(row('s1', '2026-05-06T08:10:00+08:00')).submitted_at).toBe('2026-05-06T00:10:00.000Z')
  })
})

describe('golden vectors (shared with the SQL arms)', () => {
  // SQL returns the apply image in id order, so both sides are compared sorted by id.
  const byId = <T extends { id: string }>(xs: T[]) => [...xs].sort((a, b) => (a.id < b.id ? -1 : 1))
  it('the golden file has an apply case for every kind', () => {
    expect(new Set(golden.apply.map((c) => c.proposal.kind))).toEqual(new Set(['correct_time', 'add_end', 'add_start', 'mark_day_off', 'trash']))
  })
  for (const c of golden.apply) it(`apply: ${c.name}`, () => {
    const out = hypotheticalRows(c.rows as SoundoffRow[], c.proposal as CorrectionProposal, { newId: c.newId, nowIso: c.nowIso })
    expect(byId(out.map(soundoffImageMs))).toEqual(byId(c.expected))
  })
})

describe('windowTimestamps', () => {
  const t = row('s1', '2026-05-06T00:10:00Z')
  it('time kinds contribute old AND new instants; mark_day_off/trash only the old one', () => {
    expect(windowTimestamps(t, '2026-05-07T00:00:00Z')).toEqual(['2026-05-06T00:10:00Z', '2026-05-07T00:00:00Z'])
    expect(windowTimestamps(t, null)).toEqual(['2026-05-06T00:10:00Z'])
  })
})
