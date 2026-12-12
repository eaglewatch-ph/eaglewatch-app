import { describe, it, expect } from 'vitest'
import { saFetchBounds, soundoffWindowQuery } from '@/lib/sa-payroll/fetch-window'
import { fetchSaBatchRows, sliceBatchRowsToPairWindow, type SaBatchRows } from '@/lib/sa-payroll/ledger-batch'

type Op = [string, unknown[]]
function recorder() {
  const tables: Array<{ table: string; ops: Op[] }> = []
  const client = {
    from(table: string) {
      const rec = { table, ops: [] as Op[] }
      tables.push(rec)
      const b: any = new Proxy({}, {
        get(_t, prop: string) {
          if (prop === 'then') return (res: (v: unknown) => unknown) => res({ data: [], error: null })
          return (...args: unknown[]) => { rec.ops.push([prop, args]); return b }
        },
      })
      return b
    },
  }
  return { client: client as never, tables }
}
const windowOps = (ops: Op[]) => ops.filter(([n]) => ['in', 'gte', 'lt', 'is'].includes(n))

describe('saFetchBounds', () => {
  it('golden: the ±1d pad is byte-identical to what ships today', () => {
    expect(saFetchBounds('2026-05-16', '2026-05-31')).toMatchObject({
      fetchStartDate: '2026-05-15', fetchEndDate: '2026-06-01',
      startIso: '2026-05-15T00:00:00Z', endIso: '2026-06-02T00:00:00Z',
    })
    // month/year rollover goes through addDaysPHT, not string maths
    expect(saFetchBounds('2026-12-16', '2026-12-31')).toMatchObject({ startIso: '2026-12-15T00:00:00Z', endIso: '2027-01-02T00:00:00Z' })
    expect(saFetchBounds('2026-05-16', '2026-05-31').startMs).toBe(Date.parse('2026-05-15T00:00:00Z'))
  })
})

describe('one window definition for every reader', () => {
  const P = { periodStart: '2026-05-16', periodEnd: '2026-05-31' }

  it('fetchSaBatchRows issues the SAME sa_soundoffs operators as soundoffWindowQuery', async () => {
    const batch = recorder()
    await fetchSaBatchRows(batch.client, { saIds: ['sa-1'], ...P })
    const scan = recorder()
    await soundoffWindowQuery(scan.client, ['sa-1'], saFetchBounds(P.periodStart, P.periodEnd))
    const batchOps = windowOps(batch.tables.find((t) => t.table === 'sa_soundoffs')!.ops)
    const scanOps = windowOps(scan.tables.find((t) => t.table === 'sa_soundoffs')!.ops)
    expect(batchOps).toEqual(scanOps)
    expect(scanOps).toEqual([
      ['in', ['sa_id', ['sa-1']]],
      ['gte', ['submitted_at', '2026-05-15T00:00:00Z']],
      ['lt', ['submitted_at', '2026-06-02T00:00:00Z']],
      ['is', ['deleted_at', null]],
    ])
  })

  it('slice keeps a row at the start bound and drops one at the end bound (epoch compare, +00:00 vs Z)', () => {
    const so = (id: string, at: string) => ({ id, sa_id: 'sa-1', submitted_at: at, type: 'start', status: 'on_duty', shift: 'DS' })
    const rows: SaBatchRows = {
      soundoffs: [so('in', '2026-05-15T00:00:00+00:00'), so('out', '2026-06-02T00:00:00+00:00'), so('before', '2026-05-14T23:59:59Z')],
      sp: [], det: [], other: [], incidents: [], coverups: [],
    }
    expect(sliceBatchRowsToPairWindow(rows, { periodStart: P.periodStart, periodEnd: P.periodEnd }).soundoffs.map((r) => r.id)).toEqual(['in'])
  })
})
