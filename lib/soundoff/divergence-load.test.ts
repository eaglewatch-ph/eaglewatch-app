// loadDayoffDivergences `lean` (anomaly-rule opt-in) finds exactly the same conflicts as the default load, with
// narrow cell columns and without hand-edited 'present' cells. Default callers (cron, drill page) are unchanged.
import { describe, it, expect, vi } from 'vitest'

vi.mock('@/lib/datetime/request-now', () => ({ getRequestTodayPHT: () => '2026-11-17' }))

import { loadDayoffDivergences } from './divergence-load'

type Row = Record<string, unknown>

const cell = (id: string, guard: string, date: string, status: string, over: Row = {}): Row => ({
  id, guard_id: guard, detachment_id: 'd1', work_date: date, status,
  time_in: '2026-11-16T22:00:00Z', time_out: null, hours_worked: 8, source: 'soundoff', manually_edited_at: null, ...over,
})

// PHT 2026-11-16 08:00 = 2026-11-16T00:00Z. g1 worked on the 16th (start at 08:00 PHT) but has a day_off cell;
// g2 filed a day_off for the 16th but has a 'present' cell (flagged) AND an edited 'present' cell on the 15th (never flagged).
const SOUNDOFFS: Row[] = [
  { id: 's1', guard_id: 'g1', type: 'start', submitted_at: '2026-11-16T00:00:00Z' },
  { id: 's2', guard_id: 'g2', type: 'day_off', submitted_at: '2026-11-16T01:00:00Z' },
  { id: 's3', guard_id: 'g2', type: 'day_off', submitted_at: '2026-11-15T01:00:00Z' },
]
const CELLS: Row[] = [
  cell('c1', 'g1', '2026-11-16', 'day_off'),
  cell('c2', 'g2', '2026-11-16', 'present'),
  cell('c3', 'g2', '2026-11-15', 'present', { manually_edited_at: '2026-11-15T09:00:00Z' }),
  cell('c4', 'g3', '2026-11-16', 'day_off', { manually_edited_at: '2026-11-16T09:00:00Z' }), // edited day_off still seeds g3
]

function makeSb() {
  const log: { table: string; select: string; editedFilter: boolean; status?: unknown }[] = []
  const from = (table: string) => {
    let rows: Row[] = table === 'dtr_entries' ? CELLS : table === 'guard_soundoffs' ? SOUNDOFFS : table === 'employees'
      ? [{ id: 'g1', full_name: 'One' }, { id: 'g2', full_name: 'Two' }, { id: 'g3', full_name: 'Three' }]
      : [{ id: 'd1', name: 'Alpha' }]
    const rec: { table: string; select: string; editedFilter: boolean; status?: unknown } = { table, select: '', editedFilter: false }
    log.push(rec)
    let a = 0
    let z = Infinity
    const b: Record<string, unknown> = {}
    b.select = (c: string) => { rec.select = c; return b }
    b.eq = (c: string, v: unknown) => { if (c === 'status') rec.status = v; rows = rows.filter((r) => r[c] === v); return b }
    b.is = (c: string, v: unknown) => {
      if (c === 'manually_edited_at') { rec.editedFilter = true; rows = rows.filter((r) => r[c] == null) }
      void v
      return b
    }
    b.gte = (c: string, v: string) => { rows = rows.filter((r) => (r[c] as string) >= v); return b }
    b.lte = (c: string, v: string) => { rows = rows.filter((r) => (r[c] as string) <= v); return b }
    b.in = (c: string, vs: string[]) => { rows = rows.filter((r) => vs.includes(r[c] as string)); return b }
    b.order = () => b
    b.range = (x: number, y: number) => { a = x; z = y; return b }
    b.then = (res: (v: unknown) => unknown) => res({ data: rows.slice(a, z === Infinity ? undefined : z + 1), error: null, status: 200 })
    return b
  }
  return { sb: { from }, log }
}

const key = (r: { rows: { cellId: string; guardName: string; workDate: string; kind: string }[] }) =>
  r.rows.map((x) => [x.cellId, x.guardName, x.workDate, x.kind])

describe('loadDayoffDivergences lean', () => {
  it('flags the same cells as the default load', async () => {
    const full = await loadDayoffDivergences(makeSb().sb, { days: 7 })
    const lean = await loadDayoffDivergences(makeSb().sb, { days: 7, lean: true })
    expect(key(full)).toEqual([['c1', 'One', '2026-11-16', 'worked_but_dayoff_cell'], ['c2', 'Two', '2026-11-16', 'dayoff_but_present_cell']])
    expect(key(lean)).toEqual(key(full))
  })

  it('narrows columns and skips edited present cells only in lean mode (the day_off seed read stays complete)', async () => {
    const lean = makeSb()
    await loadDayoffDivergences(lean.sb, { days: 7, lean: true })
    const leanDtr = lean.log.filter((l) => l.table === 'dtr_entries')
    expect(leanDtr.every((l) => !l.select.includes('time_in') && !l.select.includes('hours_worked'))).toBe(true)
    expect(leanDtr.find((l) => l.status === 'present')?.editedFilter).toBe(true)
    expect(leanDtr.find((l) => l.status === 'day_off')?.editedFilter).toBe(false)

    const full = makeSb()
    await loadDayoffDivergences(full.sb, { days: 7 })
    const fullDtr = full.log.filter((l) => l.table === 'dtr_entries')
    expect(fullDtr.every((l) => l.select.includes('time_in') && !l.editedFilter)).toBe(true)
  })
})
