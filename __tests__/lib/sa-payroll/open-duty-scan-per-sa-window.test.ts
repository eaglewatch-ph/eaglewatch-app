import { describe, it, expect } from 'vitest'
import { scanOpenDuties, scanOpenDutiesFromRows, type SoundoffScanRow } from '@/lib/sa-payroll/open-duty-scan'
import { saFetchBounds } from '@/lib/sa-payroll/fetch-window'
import { pagedClient } from './helpers/paged-client'

const so = (id: string, sa: string, at: string, type: 'start' | 'end'): SoundoffScanRow => ({ id, sa_id: sa, submitted_at: at, type, status: 'on_duty', shift: 'DS' })
const NOW = Date.parse('2026-09-01T00:00:00Z')

// sa-1 has an old and a recent cell; sa-2 only a recent one; sa-3 only an old one.
const cells = [
  { saId: 'sa-1', periodStart: '2026-04-01', periodEnd: '2026-04-15' },
  { saId: 'sa-1', periodStart: '2026-05-16', periodEnd: '2026-05-31' },
  { saId: 'sa-2', periodStart: '2026-05-16', periodEnd: '2026-05-31' },
  { saId: 'sa-3', periodStart: '2026-04-01', periodEnd: '2026-04-15' },
]
const rows = [
  so('a1', 'sa-1', '2026-04-05T00:00:00Z', 'start'),
  so('a2', 'sa-1', '2026-05-20T00:00:00Z', 'start'),
  so('a3', 'sa-1', '2026-05-20T10:00:00Z', 'end'),
  so('b1', 'sa-2', '2026-05-18T00:00:00Z', 'end'),
  so('b2', 'sa-2', '2026-04-05T00:00:00Z', 'start'), // before sa-2's own window: no cell of sa-2 could ever use it
  so('c1', 'sa-3', '2026-04-10T00:00:00Z', 'start'),
  so('c2', 'sa-3', '2026-05-20T00:00:00Z', 'start'), // after sa-3's own window
]

describe('scanOpenDuties per-SA windows', () => {
  it('reads each distinct per-SA window once, and the result equals the all-SA union read', async () => {
    const { client, requests } = pagedClient(rows)
    const r = await scanOpenDuties(client, cells, { nowMs: NOW })
    if (r.status !== 'ok') throw new Error('expected ok')

    // Windows: sa-1 = Apr 1..May 31, sa-2 = May 16..31 (+ sa-3 = Apr 1..15) -> three distinct windows.
    const gtes = requests.map((q) => q.ops.find(([n]) => n === 'gte')![1]).map((a) => (a as string[])[1]).sort()
    expect(gtes).toEqual([saFetchBounds('2026-04-01', '2026-04-15').startIso, saFetchBounds('2026-04-01', '2026-05-31').startIso, saFetchBounds('2026-05-16', '2026-05-31').startIso].sort())
    expect(requests.find((q) => q.ids.includes('sa-2'))!.ids).toEqual(['sa-2'])

    // Lossless: identical to scanning every row of the all-SA union.
    expect(r.cells).toEqual(scanOpenDutiesFromRows({ cells, rows, nowMs: NOW }))
  })

  it('SAs sharing a window are still read together', async () => {
    const same = ['sa-1', 'sa-2', 'sa-3'].map((saId) => ({ saId, periodStart: '2026-05-16', periodEnd: '2026-05-31' }))
    const { client, requests } = pagedClient(rows)
    await scanOpenDuties(client, same, { nowMs: NOW })
    expect(requests).toHaveLength(1)
    expect(requests[0].ids.sort()).toEqual(['sa-1', 'sa-2', 'sa-3'])
  })
})
