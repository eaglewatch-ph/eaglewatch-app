// __tests__/lib/sa-payroll/open-duty-scan.test.ts
import { describe, it, expect } from 'vitest'
import { scanOpenDutiesFromRows, dedupeOpenDuties, type SoundoffScanRow } from '@/lib/sa-payroll/open-duty-scan'
import { PAIRING_SETTINGS } from '@/lib/sa-payroll/duty-ledger'
import { buildDutyLedger } from '@/lib/sa-payroll/duty-ledger'
import { normalizeSoundoffRows } from '@/lib/sa-payroll/ledger-loader'
import { saLedgerPairKey } from '@/lib/sa-payroll/ledger-batch'

const so = (id: string, at: string, type: 'start' | 'end', sa = 'sa-1'): SoundoffScanRow =>
  ({ id, sa_id: sa, submitted_at: at, type, status: 'on_duty', shift: 'DS' })
const A = { saId: 'sa-1', periodStart: '2026-05-01', periodEnd: '2026-05-15' }
const B = { saId: 'sa-1', periodStart: '2026-05-16', periodEnd: '2026-05-31' }
const NOW = Date.parse('2026-09-01T00:00:00Z')   // far from every fixture unless a test says otherwise
const scan = (rows: SoundoffScanRow[], cells = [A, B], nowMs = NOW) => scanOpenDutiesFromRows({ cells, rows, nowMs })

describe('scanOpenDutiesFromRows', () => {
  it('a Start with no End within 24h is an open duty with id/kind/at/workDate', () => {
    const r = scan([so('s1', '2026-05-03T00:00:00Z', 'start'), so('e1', '2026-05-05T00:00:00Z', 'end')])
    const a = r.get(saLedgerPairKey(A))!
    expect(a.openDuties.map((d) => d.id).sort()).toEqual(['e1', 's1'])
    expect(a.openDuties.find((d) => d.id === 's1')).toEqual({ id: 's1', kind: 'unpaired_start', at: '2026-05-03T00:00:00Z', workDate: '2026-05-03' })
    expect(a.openDuties.find((d) => d.id === 'e1')?.kind).toBe('orphan_end')
    expect(a.openDutyCount).toBe(2)
  })

  it('a pair that crosses the period cut-off still pairs (no open duty in either cell)', () => {
    // Start 05-15 22:00 PHT, End 05-16 03:00 PHT
    const r = scan([so('s1', '2026-05-15T14:00:00Z', 'start'), so('e1', '2026-05-15T19:00:00Z', 'end')])
    expect(r.get(saLedgerPairKey(A))!.openDutyCount).toBe(0)
    expect(r.get(saLedgerPairKey(B))!.openDutyCount).toBe(0)
  })

  it('agrees with the Submit gate on the divergence shape (clipped to the cell\'s own window)', () => {
    // Same fixture as lib/sa-payroll/ledger-batch.test.ts: a Start before the gate window, its End in period.
    const cell = { saId: 'sa-1', periodStart: '2026-05-16', periodEnd: '2026-05-31' }
    const rows = [so('s1', '2026-05-14T18:30:00Z', 'start'), so('e1', '2026-05-15T17:00:00Z', 'end')]
    const got = scan(rows, [cell]).get(saLedgerPairKey(cell))!
    expect(got.openDutyCount).toBe(1)   // the orphan End — what Submit would refuse
  })

  it('the count equals the engine\'s own openDutyCount for the same rows (no second definition of "open")', () => {
    const rows = [so('s1', '2026-05-03T00:00:00Z', 'start'), so('s2', '2026-05-06T00:00:00Z', 'start'), so('e2', '2026-05-06T08:00:00Z', 'end')]
    const engine = buildDutyLedger({ periodStart: A.periodStart, periodEnd: A.periodEnd, soundoffs: normalizeSoundoffRows(rows), activities: [], coverups: [], settings: PAIRING_SETTINGS })
    expect(scan(rows, [A]).get(saLedgerPairKey(A))!.openDutyCount).toBe(engine.totals.openDutyCount)
  })

  it('pairing does not depend on payroll settings', () => {
    const rows = [so('s1', '2026-05-03T00:00:00Z', 'start'), so('e1', '2026-05-03T09:00:00Z', 'end'), so('s2', '2026-05-07T00:00:00Z', 'start')]
    const at = (settings: typeof PAIRING_SETTINGS) => buildDutyLedger({ periodStart: A.periodStart, periodEnd: A.periodEnd, soundoffs: normalizeSoundoffRows(rows), activities: [], coverups: [], settings }).openDuties.map((d) => d.id)
    expect(at({ regularDutyHours: 8, pointEventCreditMins: 15, idleMinGapMins: 30 })).toEqual(at(PAIRING_SETTINGS))
  })

  it('ON DUTY NOW: the SA\'s last open Start, 3h old, is not an open duty; a 30h-old one is', () => {
    const cell = { saId: 'sa-1', periodStart: '2026-08-16', periodEnd: '2026-08-31' }
    const nowMs = Date.parse('2026-08-30T12:00:00Z')
    const fresh = scanOpenDutiesFromRows({ cells: [cell], rows: [so('s1', '2026-08-30T09:00:00Z', 'start')], nowMs }).get(saLedgerPairKey(cell))!
    expect(fresh.openDutyCount).toBe(0)
    expect(fresh.openDuties).toEqual([])
    expect(fresh.onDutyNow?.id).toBe('s1')
    const stale = scanOpenDutiesFromRows({ cells: [cell], rows: [so('s1', '2026-08-29T06:00:00Z', 'start')], nowMs }).get(saLedgerPairKey(cell))!
    expect(stale.openDutyCount).toBe(1)
    expect(stale.onDutyNow).toBeNull()
  })

  it('NO CAP: 300 cells (30 SAs × 10 periods) all come back, including the oldest', () => {
    const cells = Array.from({ length: 300 }, (_, i) => {
      const sa = `sa-${i % 30}`
      const m = String(1 + Math.floor(i / 30)).padStart(2, '0')
      return { saId: sa, periodStart: `2025-${m}-01`, periodEnd: `2025-${m}-15` }
    })
    const r = scanOpenDutiesFromRows({ cells, rows: [], nowMs: NOW })
    expect(r.size).toBe(300)
    expect(r.has(saLedgerPairKey(cells[0]))).toBe(true)
  })

  it('twin-duplicated cells collapse to one (same SA + window)', () => {
    expect(scan([], [A, { ...A }]).size).toBe(1)
  })
})

describe('dedupeOpenDuties', () => {
  it('one row per sound-off id even if two cells carry it (guard against an engine change)', () => {
    const d = { id: 's1', kind: 'unpaired_start' as const, at: '2026-05-15T14:00:00Z', workDate: '2026-05-15' }
    const m = dedupeOpenDuties([{ cellKey: 'a', duties: [d] }, { cellKey: 'b', duties: [d, { ...d, id: 's2' }] }])
    expect([...m.keys()].sort()).toEqual(['s1', 's2'])
    expect(m.get('s1')!.cellKeys).toEqual(['a', 'b'])
  })
})
