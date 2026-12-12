import { describe, it, expect } from 'vitest'
import { partitionBySa, buildLedgersFromBatchRows, type SaBatchRows } from '@/lib/sa-payroll/ledger-batch'

const SETTINGS = { regularDutyHours: 12, pointEventCreditMins: 60, idleMinGapMins: 0 }

describe('partitionBySa', () => {
  it('groups rows by the given key and drops rows missing it', () => {
    const m = partitionBySa([
      { sa_id: 'a', v: 1 }, { sa_id: 'b', v: 2 }, { sa_id: 'a', v: 3 }, { v: 4 },
    ], 'sa_id')
    expect(m.get('a')!.map((r: any) => r.v)).toEqual([1, 3])
    expect(m.get('b')!.map((r: any) => r.v)).toEqual([2])
    expect(m.size).toBe(2)
  })
})

describe('buildLedgersFromBatchRows', () => {
  const empty: SaBatchRows = { soundoffs: [], sp: [], det: [], other: [], incidents: [], coverups: [] }

  it('returns a summary for EVERY requested SA, including ones with zero rows', () => {
    const out = buildLedgersFromBatchRows({
      saIds: ['a', 'b'],
      periodStart: '2026-06-16', periodEnd: '2026-06-30',
      rows: empty, settings: SETTINGS,
    })
    expect([...out.keys()].sort()).toEqual(['a', 'b'])
    expect(out.get('a')!.totals.workedMins).toBe(0)
  })

  it('routes each SA-s rows to its own ledger (12h duty for a, day-off for b)', () => {
    const out = buildLedgersFromBatchRows({
      saIds: ['a', 'b'],
      periodStart: '2026-06-16', periodEnd: '2026-06-30',
      rows: {
        ...empty,
        soundoffs: [
          { sa_id: 'a', submitted_at: '2026-06-16T22:00:00Z', type: 'start', status: 'on_duty', shift: 'NS' },
          { sa_id: 'a', submitted_at: '2026-06-17T10:00:00Z', type: 'end', status: 'on_duty', shift: 'NS' },
          { sa_id: 'b', submitted_at: '2026-06-17T00:00:00Z', type: 'start', status: 'day_off', shift: null },
        ],
      },
      settings: SETTINGS,
    })
    expect(out.get('a')!.totals.workedMins).toBe(720)
    expect(out.get('a')!.totals.dayOffCount).toBe(0)
    expect(out.get('b')!.totals.workedMins).toBe(0)
    expect(out.get('b')!.totals.dayOffCount).toBe(1)
  })

  it('keys cover-ups by guard_id (dtr_entries key space)', () => {
    const out = buildLedgersFromBatchRows({
      saIds: ['a'],
      periodStart: '2026-06-16', periodEnd: '2026-06-30',
      rows: {
        ...empty,
        coverups: [{
          guard_id: 'a', id: 'dtr1', work_date: '2026-06-17',
          time_in: '2026-06-17T06:00:00Z', time_out: '2026-06-17T18:00:00Z',
          hours_worked: 12, shift: 'DS', status: 'present',
          detachments: { name: 'McDo Bamban', clients: { name: "McDonald's PH" } },
        }],
      },
      settings: SETTINGS,
    })
    expect(out.get('a')!.totals.coverupCount).toBe(1)
    expect(out.get('a')!.totals.coverupMins).toBe(720)
  })
})
