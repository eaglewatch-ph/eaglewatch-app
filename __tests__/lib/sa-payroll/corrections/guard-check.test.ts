import { describe, it, expect, vi } from 'vitest'
import { checkGuardedChange } from '@/lib/sa-payroll/corrections/guard-check'
import { anomaliesOf, wouldCreateAnomaly } from '@/lib/sa-payroll/corrections/anomaly'
import { windowLedgers, type CanonicalContext } from '@/lib/sa-payroll/corrections/canonical'
import { guardChangeTimestamps } from '@/lib/sa-payroll/corrections/rules'
import { affectedWindows, type SaWindow } from '@/lib/sa-payroll/corrections/windows'
import { PAIRING_SETTINGS } from '@/lib/sa-payroll/duty-ledger'
import type { GuardChange, SoundoffRow } from '@/lib/sa-payroll/corrections/types'
import { PERIOD_1, PERIOD_2, SA, uid } from './fake-admin'

vi.mock('@/lib/supabase/admin', () => ({ hasAdminClient: () => false, createAdminClient: () => { throw new Error('not in tests') } }))

const W1: SaWindow = { startDate: '2026-05-01', endDate: '2026-05-15' }
const W2: SaWindow = { startDate: '2026-05-16', endDate: '2026-05-31' }
const NOW_ISO = '2026-05-20T00:00:00Z'
const EMPTY = { soundoffs: [], sp: [], det: [], other: [], incidents: [], coverups: [] }
const H = 3_600_000
const at = (base: string, plusMs: number) => new Date(Date.parse(base) + plusMs).toISOString()
// 6 May 08:00 PHT; 10 May 08:00 PHT
const D6 = '2026-05-06T00:00:00Z'
const D10 = '2026-05-10T00:00:00Z'

const row = (n: number, type: SoundoffRow['type'], submitted_at: string, o: Partial<SoundoffRow> = {}): SoundoffRow => ({
  id: uid(n), sa_id: SA, submitted_at, type, status: type === 'day_off' ? 'day_off' : 'on_duty', shift: type === 'day_off' ? null : 'DS', deleted_at: null, ...o,
})

/** The engine path with no other sources: exactly what the preview feeds buildDutyLedger when an SA has no inspections. */
function judge(all: SoundoffRow[], change: GuardChange, windows: SaWindow[] = [W1], nowIso = NOW_ISO) {
  const ctx: CanonicalContext = { saId: SA, target: all[0], windows, timestamps: [], all, periods: [] }
  const inputs = { sources: windows.map(() => EMPTY), settings: PAIRING_SETTINGS }
  return checkGuardedChange(ctx, inputs, change, nowIso)
}
const edit = (n: number, patch: Extract<GuardChange, { kind: 'edit' }>['patch']): GuardChange => ({ kind: 'edit', soundoffId: uid(n), patch })
const ids = (v: ReturnType<typeof judge>) => v.created.map((c) => `${c.kind}:${c.rowId}`)

describe('wouldCreateAnomaly: Edit type transitions (all nine, on a lone row and inside a closed pair)', () => {
  type Case = { name: string; rows: SoundoffRow[]; change: GuardChange; created: string[] }
  const lone = (type: SoundoffRow['type']) => [row(1, type, D6)]
  const pair = () => [row(1, 'start', D6), row(2, 'end', at(D6, 10 * H))]
  const cases: Case[] = [
    // lone Start (open): the Start is already an anomaly
    { name: 'lone Start -> start (shift only)', rows: lone('start'), change: edit(1, { type: 'start', shift: 'NS' }), created: [] },
    { name: 'lone Start -> end: open Start becomes an orphan End', rows: lone('start'), change: edit(1, { type: 'end' }), created: [`orphan_end:${uid(1)}`] },
    { name: 'lone Start -> day_off', rows: lone('start'), change: edit(1, { type: 'day_off', shift: null }), created: [] },
    // lone End (orphan)
    { name: 'lone End -> end', rows: lone('end'), change: edit(1, { type: 'end', shift: 'NS' }), created: [] },
    { name: 'lone End -> start: orphan End becomes an open Start', rows: lone('end'), change: edit(1, { type: 'start' }), created: [`unpaired_start:${uid(1)}`] },
    { name: 'lone End -> day_off', rows: lone('end'), change: edit(1, { type: 'day_off', shift: null }), created: [] },
    // lone day_off (clean)
    { name: 'lone day_off -> day_off', rows: lone('day_off'), change: edit(1, { type: 'day_off' }), created: [] },
    { name: 'lone day_off -> start: a new open Start', rows: lone('day_off'), change: edit(1, { type: 'start', shift: 'DS' }), created: [`unpaired_start:${uid(1)}`] },
    { name: 'lone day_off -> end: a new orphan End', rows: lone('day_off'), change: edit(1, { type: 'end', shift: 'DS' }), created: [`orphan_end:${uid(1)}`] },
    // inside a closed Start+End pair
    { name: 'pair, Start -> start (shift only)', rows: pair(), change: edit(1, { shift: 'NS' }), created: [] },
    { name: 'pair, Start -> end: two Ends, both orphans', rows: pair(), change: edit(1, { type: 'end' }), created: [`orphan_end:${uid(1)}`, `orphan_end:${uid(2)}`] },
    { name: 'pair, Start -> day_off: the End loses its Start', rows: pair(), change: edit(1, { type: 'day_off', shift: null }), created: [`orphan_end:${uid(2)}`] },
    { name: 'pair, End -> end (shift only)', rows: pair(), change: edit(2, { shift: 'NS' }), created: [] },
    { name: 'pair, End -> start: the first Start stays open, the new one is a stray', rows: pair(), change: edit(2, { type: 'start' }), created: [`unpaired_start:${uid(1)}`, `unpaired_start:${uid(2)}`] },
    { name: 'pair, End -> day_off: the Start is left open (and the day-off sits over it)', rows: pair(), change: edit(2, { type: 'day_off', shift: null }), created: [`day_off_over_open_duty:${uid(2)}`, `unpaired_start:${uid(1)}`] },
  ]
  it.each(cases)('$name', ({ rows, change, created }) => {
    const v = judge(rows, change)
    expect(ids(v).sort()).toEqual([...created].sort())
    expect(v.creates).toBe(created.length > 0)
  })

  it('an Edit that only changes cities (no engine field) never creates an anomaly, even on an already-broken timeline', () => {
    expect(judge([row(1, 'start', D6)], edit(1, { cities: ['Cebu'] }))).toEqual({ creates: false, created: [] })
  })

  it('day_off -> Start while ANOTHER Start is open: the new Start is a stray open duty', () => {
    const rows = [row(1, 'start', D6), row(2, 'day_off', at(D6, 3 * H))]
    // before: S1 open and a day-off filed over it (already broken); after: the day-off is a second Start
    const v = judge(rows, edit(2, { type: 'start', shift: 'DS' }))
    expect(ids(v)).toEqual([`unpaired_start:${uid(2)}`])
  })

  it('Start -> day_off while ANOTHER Start is open: the day-off lands over the open duty', () => {
    const rows = [row(1, 'start', D6), row(2, 'start', at(D6, 3 * H))]   // S1 open, S2 stray (both already open)
    const v = judge(rows, edit(2, { type: 'day_off', shift: null }))
    expect(ids(v)).toEqual([`day_off_over_open_duty:${uid(2)}`])
  })

  it('IDENTITY, not count: a day-off that was ALREADY over an open duty is not a new anomaly when only its shift note changes', () => {
    const rows = [row(1, 'start', D6), row(2, 'day_off', at(D6, 3 * H))]
    expect(judge(rows, edit(2, { type: 'day_off' }))).toEqual({ creates: false, created: [] })
  })

  it('a day-off 25 h after an open Start is not "over" it (the Start is out of the 24 h reach)', () => {
    const rows = [row(1, 'start', D6), row(2, 'start', at(D6, 25 * H))]
    expect(judge(rows, edit(2, { type: 'day_off', shift: null })).creates).toBe(false)
  })

  it('refuses a patch whose type and status disagree', () => {
    expect(() => judge([row(1, 'start', D6)], edit(1, { type: 'start', status: 'day_off' }))).toThrow(/disagree/)
  })
})

describe('wouldCreateAnomaly: identities, not counts', () => {
  it('equal count, new orphan: trashing the closing End AND an old stray End swaps one anomaly for another', () => {
    const E0 = row(1, 'end', '2026-05-03T00:00:00Z')            // an old orphan End: the only anomaly before
    const S = row(2, 'start', D6)
    const E = row(3, 'end', at(D6, 10 * H))
    const rows = [E0, S, E]
    const v = judge(rows, { kind: 'trash_many', ids: [uid(1), uid(3)] })
    const state = (r: SoundoffRow[]) => anomaliesOf({ ledgers: windowLedgers({ saId: SA, target: r[0], windows: [W1], timestamps: [], all: r, periods: [] }, { sources: [EMPTY], settings: PAIRING_SETTINGS }, r), rows: r }, Date.parse(NOW_ISO))
    expect(state(rows)).toHaveLength(1)
    expect(state(rows.map((r) => (r.id === E0.id || r.id === E.id ? { ...r, deleted_at: NOW_ISO } : r)))).toHaveLength(1)   // same COUNT
    expect(ids(v)).toEqual([`unpaired_start:${uid(2)}`])                                                                    // different IDENTITY
  })

  it('wouldCreateAnomaly itself is directional: fixing a timeline (fewer anomalies) passes, breaking the same timeline is named', () => {
    const pair = [row(1, 'start', D6), row(2, 'end', at(D6, 10 * H))]
    const broken = pair.map((r) => (r.id === uid(2) ? { ...r, deleted_at: NOW_ISO } : r))
    const stateOf = (r: SoundoffRow[]) => ({ ledgers: windowLedgers({ saId: SA, target: r[0], windows: [W1], timestamps: [], all: r, periods: [] }, { sources: [EMPTY], settings: PAIRING_SETTINGS }, r), rows: r })
    expect(wouldCreateAnomaly(stateOf(broken), stateOf(pair), Date.parse(NOW_ISO))).toEqual({ creates: false, created: [] })
    expect(wouldCreateAnomaly(stateOf(pair), stateOf(broken), Date.parse(NOW_ISO))).toEqual({ creates: true, created: [{ kind: 'unpaired_start', rowId: uid(1) }] })
  })
})

describe('wouldCreateAnomaly: retag (earlier stays Start, later Start becomes End)', () => {
  const retag = (a: number, b: number): GuardChange => ({ kind: 'retag', earlierId: uid(a), laterId: uid(b) })

  it('two stray Starts 10 h apart become one closed duty', () => {
    expect(judge([row(1, 'start', D6), row(2, 'start', at(D6, 10 * H))], retag(1, 2))).toEqual({ creates: false, created: [] })
  })
  it('24 h pairing edge: exactly 24 h apart still pairs (allowed)', () => {
    expect(judge([row(1, 'start', D6), row(2, 'start', at(D6, 24 * H))], retag(1, 2)).creates).toBe(false)
  })
  it('24 h pairing edge: 24 h + 1 min apart cannot pair, the new End is an orphan (refused)', () => {
    const v = judge([row(1, 'start', D6), row(2, 'start', at(D6, 24 * H + 60_000))], retag(1, 2))
    expect(ids(v)).toEqual([`orphan_end:${uid(2)}`])
  })
  it('refused when the earlier Start already has its own End: the retagged row is a second End', () => {
    const rows = [row(1, 'start', D6), row(2, 'end', at(D6, 8 * H)), row(3, 'start', at(D6, 10 * H))]
    expect(ids(judge(rows, retag(1, 3)))).toEqual([`orphan_end:${uid(3)}`])
  })
  it('malformed retags throw (not two live Starts, wrong order, same row)', () => {
    const rows = [row(1, 'start', D6), row(2, 'end', at(D6, 8 * H)), row(3, 'start', at(D6, 10 * H))]
    expect(() => judge(rows, retag(1, 2))).toThrow(/two Starts/)
    expect(() => judge(rows, retag(3, 1))).toThrow(/earlier row first/)
    expect(() => judge(rows, retag(1, 1))).toThrow()
  })
})

describe('wouldCreateAnomaly: trash_many', () => {
  const trash = (...n: number[]): GuardChange => ({ kind: 'trash_many', ids: n.map(uid) })
  const pair = [row(1, 'start', D6), row(2, 'end', at(D6, 10 * H))]

  it('a whole Start+End pair together: nothing left over', () => {
    expect(judge(pair, trash(1, 2)).creates).toBe(false)
  })
  it('a Start whose End stays: the End becomes an orphan', () => {
    expect(ids(judge(pair, trash(1)))).toEqual([`orphan_end:${uid(2)}`])
  })
  it('the End that closes a Start: the Start is open again', () => {
    expect(ids(judge(pair, trash(2)))).toEqual([`unpaired_start:${uid(1)}`])
  })
  it('the End that closes a Start when a LATER Start exists (the own-Trash race shape): refused, and the earlier Start is named', () => {
    const rows = [...pair, row(3, 'start', D10)]
    const v = judge(rows, trash(2))
    expect(v.creates).toBe(true)
    expect(ids(v)).toEqual([`unpaired_start:${uid(1)}`])
  })
  it('already-broken rows may be trashed: an orphan End, a lone open Start, a day-off', () => {
    expect(judge([row(1, 'end', D6)], trash(1)).creates).toBe(false)
    expect(judge([row(1, 'start', D6)], trash(1)).creates).toBe(false)
    expect(judge([row(1, 'day_off', D6)], trash(1)).creates).toBe(false)
  })
  it('a day-off trash never matters; trashing the stray (second) Start of two is fine', () => {
    expect(judge([row(1, 'start', D6), row(2, 'start', at(D6, 3 * H))], trash(2)).creates).toBe(false)
  })
  it('duplicate ids in the list are one row; an unknown or already-trashed id throws', () => {
    expect(judge(pair, trash(1, 1, 2)).creates).toBe(false)
    expect(() => judge(pair, trash(9))).toThrow()
    expect(() => judge([row(1, 'start', D6, { deleted_at: '2026-05-07T00:00:00Z' })], trash(1))).toThrow(/already trashed/)
    expect(() => judge(pair, { kind: 'trash_many', ids: [] })).toThrow(/nothing to trash/)
  })
  it('does not mutate the rows it was given', () => {
    const frozen = JSON.stringify(pair)
    judge(pair, trash(1, 2))
    expect(JSON.stringify(pair)).toBe(frozen)
  })
})

describe('wouldCreateAnomaly: window boundary', () => {
  // Start 15 May 20:00 PHT (period 1) and End 16 May 08:00 PHT (period 2): the pair straddles the 15th/16th boundary
  const S = row(1, 'start', '2026-05-15T12:00:00Z')
  const E = row(2, 'end', '2026-05-16T00:00:00Z')

  it('the windows to load come from the named rows: both periods, because each row sits in both padded windows', () => {
    const periods = [PERIOD_1, PERIOD_2]
    expect(affectedWindows(periods, guardChangeTimestamps([S, E], { kind: 'trash_many', ids: [uid(2)] }))).toEqual([W1, W2])
  })
  it('trashing the End in period 2 re-opens the Start that belongs to period 1 (seen with both windows loaded)', () => {
    const v = judge([S, E], { kind: 'trash_many', ids: [uid(2)] }, [W1, W2])
    expect(ids(v)).toEqual([`unpaired_start:${uid(1)}`])
  })
  it('an End -> day_off Edit across the boundary is refused the same way', () => {
    expect(judge([S, E], edit(2, { type: 'day_off', shift: null }), [W1, W2]).creates).toBe(true)
  })
  it('an anomaly present in BOTH windows is one identity (no double count, no false "new")', () => {
    // a lone Start inside the overlap of both padded windows, owned by period 1
    const lone = row(3, 'start', '2026-05-15T12:00:00Z')
    expect(judge([lone], edit(3, { shift: 'NS' }), [W1, W2])).toEqual({ creates: false, created: [] })
  })
  it('guardChangeTimestamps names the rows\' own instants, and throws on a row it was not given', () => {
    expect(guardChangeTimestamps([S, E], { kind: 'retag', earlierId: uid(1), laterId: uid(2) })).toEqual([S.submitted_at, E.submitted_at])
    expect(() => guardChangeTimestamps([S], { kind: 'edit', soundoffId: uid(2), patch: {} })).toThrow()
  })
})

describe('wouldCreateAnomaly: the on-duty-now exemption (re-opening a RECENT duty is not an anomaly)', () => {
  const NOW = '2026-05-20T12:00:00Z'
  const ago = (h: number) => at(NOW, -h * H)
  const trashEnd = (n: number): GuardChange => ({ kind: 'trash_many', ids: [uid(n)] })

  it('trashing the End of a duty started 3 h ago, nothing later: the SA is simply on duty again (allowed)', () => {
    const rows = [row(1, 'start', ago(3)), row(2, 'end', ago(1))]
    expect(judge(rows, trashEnd(2), [W2], NOW)).toEqual({ creates: false, created: [] })
  })
  it('same, but a LATER Start exists: the first Start is on duty and the later one is a stray split (refused, the stray is named)', () => {
    const rows = [row(1, 'start', ago(3)), row(2, 'end', ago(2)), row(3, 'start', ago(1))]
    const v = judge(rows, trashEnd(2), [W2], NOW)
    expect(v.creates).toBe(true)
    expect(ids(v)).toEqual([`unpaired_start:${uid(3)}`])
  })
  it('same, but the Start is 30 h old: a stale open duty (refused)', () => {
    const rows = [row(1, 'start', ago(30)), row(2, 'end', ago(29))]
    expect(ids(judge(rows, trashEnd(2), [W2], NOW))).toEqual([`unpaired_start:${uid(1)}`])
  })
  it('the 24 h edge: 23 h 59 m old is on duty (allowed), exactly 24 h is stale (refused)', () => {
    const mk = (h: number) => [row(1, 'start', ago(h)), row(2, 'end', ago(h - 0.5))]
    expect(judge(mk(24 - 1 / 60), trashEnd(2), [W2], NOW).creates).toBe(false)
    expect(judge(mk(24), trashEnd(2), [W2], NOW).creates).toBe(true)
  })
  it('an orphan End is never exempt: Start -> End on a recent lone Start is still refused', () => {
    expect(ids(judge([row(1, 'start', ago(3))], edit(1, { type: 'end' }), [W2], NOW))).toEqual([`orphan_end:${uid(1)}`])
  })
  it('End -> day_off on a recent duty: the Start is on duty (exempt) but the day-off over it is still refused', () => {
    const rows = [row(1, 'start', ago(3)), row(2, 'end', ago(1))]
    expect(ids(judge(rows, edit(2, { type: 'day_off', shift: null }), [W2], NOW))).toEqual([`day_off_over_open_duty:${uid(2)}`])
  })
  it('a recent day-off -> Start with nothing else open: an SA on duty (allowed)', () => {
    expect(judge([row(1, 'day_off', ago(2))], edit(1, { type: 'start', shift: 'DS' }), [W2], NOW).creates).toBe(false)
  })
})
