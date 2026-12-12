// Runs the correction rules through the REAL engine (buildDutyLedger) and PR 1's fingerprintLedger:
// a correction must change the period fingerprint exactly when it changes the payroll output.
// Everything here uses the RAW engine summary — splitOnDutyNow is never applied before fingerprinting or counting.
import { describe, it, expect } from 'vitest'
import { buildDutyLedger, PAIRING_SETTINGS, DAY24_MS } from '@/lib/sa-payroll/duty-ledger'
import { fingerprintLedger } from '@/lib/sa-payroll/ledger-fingerprint'
import { normalizeSoundoffRows } from '@/lib/sa-payroll/ledger-loader'
import { hypotheticalRows, engineSoundoffs, validateProposal } from '@/lib/sa-payroll/corrections/rules'
import type { CorrectionKind, CorrectionProposal, SoundoffRow } from '@/lib/sa-payroll/corrections/types'

const SA = 'sa-1'
const P1 = { periodStart: '2026-05-01', periodEnd: '2026-05-15' }
const P2 = { periodStart: '2026-05-16', periodEnd: '2026-05-31' }
const row = (id: string, at: string, type: 'start' | 'end' | 'day_off' = 'start', over: Partial<SoundoffRow> = {}): SoundoffRow => ({
  id, sa_id: SA, submitted_at: at, type, status: type === 'day_off' ? 'day_off' : 'on_duty', shift: type === 'day_off' ? null : 'DS', deleted_at: null, ...over,
})
const prop = (soundoffId: string, kind: CorrectionKind, proposedAt: string | null, saId = SA): CorrectionProposal => ({ saId, soundoffId, kind, proposedAt, reason: 'test' })
const NEW = { newId: 'new-1', nowIso: '2026-05-20T00:00:00.000Z' }

/** Engine summary of one SA's rows for a period: deleted rows are dropped by engineSoundoffs, nothing else is applied. */
const summary = (rows: SoundoffRow[], p = P1) =>
  buildDutyLedger({ ...p, soundoffs: normalizeSoundoffRows(engineSoundoffs(rows)), activities: [], coverups: [], settings: PAIRING_SETTINGS })
const fp = (rows: SoundoffRow[], p = P1) => fingerprintLedger({ ...p, summary: summary(rows, p) })
const open = (rows: SoundoffRow[], p = P1) => summary(rows, p).openDuties.length
const apply = (rows: SoundoffRow[], p: CorrectionProposal) => hypotheticalRows(rows, p, NEW)

describe('payroll fingerprint effect of a correction', () => {
  it('add_end that closes an open Start in the period CHANGES the period fingerprint', () => {
    const rows = [row('s1', '2026-05-06T00:10:00Z')]
    expect(open(rows)).toBe(1)
    const after = apply(rows, prop('s1', 'add_end', '2026-05-06T10:00:00Z'))
    expect(open(after)).toBe(0)
    expect(fp(after)).not.toBe(fp(rows))
  })

  it('trash of a stray duplicate Start that sits only in the pad zone of ANOTHER period does NOT change that period fingerprint (control: it does change its own period)', () => {
    // A and B are PHT 15 May 09:00 / 10:00: inside period 2\'s padded window, but their workDate is in period 1.
    const rows = [
      row('a', '2026-05-15T01:00:00Z'), row('b', '2026-05-15T02:00:00Z'),
      row('s', '2026-05-20T00:00:00Z'), row('e', '2026-05-20T10:00:00Z', 'end'),
    ]
    const after = apply(rows, prop('b', 'trash', null))
    expect(fp(after, P2)).toBe(fp(rows, P2))
    // control: for period 1 the same trash removes an open duty (2 -> 1), so that fingerprint moves
    expect(open(rows, P1)).toBe(2)
    expect(open(after, P1)).toBe(1)
    expect(fp(after, P1)).not.toBe(fp(rows, P1))
  })

  it('correct_time that keeps the pairing and the Manila day but moves minutes changes it (hours change)', () => {
    const rows = [row('s1', '2026-05-06T00:10:00Z'), row('e1', '2026-05-06T10:00:00Z', 'end')]
    const after = apply(rows, prop('s1', 'correct_time', '2026-05-06T00:40:00Z'))
    expect(open(after)).toBe(0)
    expect(summary(after).duties[0].durationMins).toBe(summary(rows).duties[0].durationMins - 30)
    expect(fp(after)).not.toBe(fp(rows))
  })

  it('correct_time on a day-off row across midnight PHT changes dayOffs, so it changes it; within the same PHT day it does not', () => {
    const rows = [row('d1', '2026-05-06T15:00:00Z', 'day_off')] // PHT 6 May 23:00
    expect(summary(rows).dayOffs).toEqual([{ workDate: '2026-05-06' }])
    const across = apply(rows, prop('d1', 'correct_time', '2026-05-06T17:00:00Z')) // PHT 7 May 01:00
    expect(summary(across).dayOffs).toEqual([{ workDate: '2026-05-07' }])
    expect(fp(across)).not.toBe(fp(rows))
    const same = apply(rows, prop('d1', 'correct_time', '2026-05-06T15:30:00Z')) // PHT 6 May 23:30
    expect(fp(same)).toBe(fp(rows))
  })

  it('the replacement id of an added End is irrelevant: two different newId values give the same fingerprint', () => {
    const rows = [row('s1', '2026-05-06T00:10:00Z')]
    const p = prop('s1', 'add_end', '2026-05-06T10:00:00Z')
    const a = hypotheticalRows(rows, p, { newId: 'aaaa', nowIso: NEW.nowIso })
    const b = hypotheticalRows(rows, p, { newId: 'zzzz', nowIso: NEW.nowIso })
    expect(fp(a)).toBe(fp(b))
  })
})

describe('trash through the real engine', () => {
  it('hypotheticalRows(trash) + engineSoundoffs() takes an unpaired Start out of openDuties (1 -> 0); WITHOUT engineSoundoffs the trashed row is still open (the bug this test guards)', () => {
    const rows = [row('s1', '2026-05-06T00:10:00Z')]
    const after = apply(rows, prop('s1', 'trash', null))
    expect(after).toHaveLength(1) // kept for hashing
    expect(open(rows)).toBe(1)
    expect(open(after)).toBe(0)
    const raw = buildDutyLedger({ ...P1, soundoffs: normalizeSoundoffRows(after), activities: [], coverups: [], settings: PAIRING_SETTINGS })
    expect(raw.openDuties.map((o) => o.id)).toEqual(['s1'])
  })

  it('neighbour pairing: trashing the stray duplicate Start B leaves A paired with the End (open 1 -> 0)', () => {
    const rows = [row('a', '2026-05-06T00:00:00Z'), row('b', '2026-05-06T01:00:00Z'), row('e', '2026-05-06T10:00:00Z', 'end')]
    expect(summary(rows).openDuties.map((o) => o.id)).toEqual(['b'])
    const after = apply(rows, prop('b', 'trash', null))
    const s = summary(after)
    expect(s.openDuties).toHaveLength(0)
    expect(s.duties).toHaveLength(1)
    expect(s.duties[0].startAt).toBe('2026-05-06T00:00:00Z')
  })

  it('neighbour pairing: Start A 2 days earlier (flushed open) -> trashing A: 1 -> 0 and B still pairs the End', () => {
    const rows = [row('a', '2026-05-04T00:00:00Z'), row('b', '2026-05-06T01:00:00Z'), row('e', '2026-05-06T10:00:00Z', 'end')]
    expect(summary(rows).openDuties.map((o) => o.id)).toEqual(['a'])
    const after = apply(rows, prop('a', 'trash', null))
    const s = summary(after)
    expect(s.openDuties).toHaveLength(0)
    expect(s.duties.map((d) => d.startAt)).toEqual(['2026-05-06T01:00:00Z'])
  })

  it('trash of an End that closed a duty re-opens the Start: openDuties 0 -> 1 (this is what would_worsen refuses)', () => {
    const rows = [row('s1', '2026-05-06T00:10:00Z'), row('e1', '2026-05-06T10:00:00Z', 'end')]
    expect(open(rows)).toBe(0)
    expect(open(apply(rows, prop('e1', 'trash', null)))).toBe(1)
  })
})

describe('the 24h rule agrees with the engine at the boundary', () => {
  const start = row('s1', '2026-05-06T00:10:00.000Z')
  const t0 = Date.parse(start.submitted_at)
  const at = (offsetMs: number) => new Date(t0 + offsetMs).toISOString()
  const verdict = (iso: string) =>
    validateProposal({ proposal: prop('s1', 'add_end', iso), target: start, rows: [start], openKind: 'unpaired_start', onDutyNow: false, nowMs: Date.parse('2026-06-01T00:00:00Z') })

  it('exactly 24h: the rule allows it AND the engine pairs it', () => {
    expect(verdict(at(DAY24_MS))).toEqual({ ok: true })
    expect(open(apply([start], prop('s1', 'add_end', at(DAY24_MS))))).toBe(0)
  })
  it('24h + 1ms: the rule refuses it AND the engine would leave both sides open', () => {
    expect(verdict(at(DAY24_MS + 1))).toMatchObject({ ok: false, code: 'gap_too_long' })
    expect(open(apply([start], prop('s1', 'add_end', at(DAY24_MS + 1))))).toBe(2) // flushed Start + orphan End
  })
  it('add_start mirrors it: exactly 24h before an End pairs, 24h + 1ms before does not', () => {
    const end = row('e1', '2026-05-07T00:10:00.000Z', 'end')
    const run = (iso: string) => validateProposal({ proposal: prop('e1', 'add_start', iso), target: end, rows: [end], openKind: 'orphan_end', onDutyNow: false, nowMs: Date.parse('2026-06-01T00:00:00Z') })
    const exact = '2026-05-06T00:10:00.000Z', over = '2026-05-06T00:09:59.999Z'
    expect(run(exact)).toEqual({ ok: true })
    expect(open(apply([end], prop('e1', 'add_start', exact)))).toBe(0)
    expect(run(over)).toMatchObject({ code: 'gap_too_long' })
    expect(open(apply([end], prop('e1', 'add_start', over)))).toBe(2)
  })
})

describe('add_end placed after a STRAY second Start (F9)', () => {
  it('the engine keeps the FIRST Start and flags the second, so the End pairs the first and the target stays open (Task 8 reports this as still_open)', () => {
    const rows = [row('s1', '2026-05-06T00:00:00Z'), row('s2', '2026-05-06T01:00:00Z')]
    // s2 is the stray duplicate (the open duty a corrector would target)
    expect(summary(rows).openDuties.map((o) => o.id).sort()).toEqual(['s1', 's2'])
    const p = prop('s2', 'add_end', '2026-05-06T10:00:00Z')
    // the pure rules cannot see this: they accept the proposal ...
    expect(validateProposal({ proposal: p, target: rows[1], rows, openKind: 'unpaired_start', onDutyNow: false, nowMs: Date.parse('2026-06-01T00:00:00Z') })).toEqual({ ok: true })
    // ... but through the real engine the new End pairs s1, and s2 is STILL open
    const s = summary(apply(rows, p))
    expect(s.duties.map((d) => d.startAt)).toEqual(['2026-05-06T00:00:00Z'])
    expect(s.openDuties.map((o) => o.id)).toEqual(['s2'])
  })
})
