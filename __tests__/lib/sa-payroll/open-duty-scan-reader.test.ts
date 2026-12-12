import { describe, it, expect, vi, afterEach } from 'vitest'
import { scanOpenDuties, type SoundoffScanRow } from '@/lib/sa-payroll/open-duty-scan'
import { saFetchBounds } from '@/lib/sa-payroll/fetch-window'
import { saLedgerPairKey } from '@/lib/sa-payroll/ledger-batch'
import { pagedClient } from './helpers/paged-client'

// splitOnDutyNow is the clock-touching step of the PURE core; the real one runs unless a test arms the throw.
const core = vi.hoisted(() => ({ throwIt: false }))
vi.mock('@/lib/sa-payroll/on-duty-now', async (orig) => {
  const actual = await orig<typeof import('@/lib/sa-payroll/on-duty-now')>()
  return { ...actual, splitOnDutyNow: (...a: Parameters<typeof actual.splitOnDutyNow>) => { if (core.throwIt) throw new Error('core bug'); return actual.splitOnDutyNow(...a) } }
})
afterEach(() => { core.throwIt = false; vi.restoreAllMocks() })

const so = (id: string, sa: string, at: string, type: 'start' | 'end'): SoundoffScanRow => ({ id, sa_id: sa, submitted_at: at, type, status: 'on_duty', shift: 'DS' })
const NOW = Date.parse('2026-09-01T00:00:00Z')
const manySas = (n: number) => Array.from({ length: n }, (_, i) => ({ saId: `sa-${i}`, periodStart: '2026-05-16', periodEnd: '2026-05-31' }))

describe('scanOpenDuties', () => {
  const cells = [
    { saId: 'sa-1', periodStart: '2026-04-16', periodEnd: '2026-04-30' },
    { saId: 'sa-1', periodStart: '2026-05-16', periodEnd: '2026-05-31' },
  ]

  it('reads ONE union window with the shared bounds and operators', async () => {
    const { client, requests } = pagedClient<SoundoffScanRow>([])
    await scanOpenDuties(client, cells, { nowMs: NOW })
    const union = saFetchBounds('2026-04-16', '2026-05-31')
    const ops = requests[0].ops.filter(([n]) => ['gte', 'lt', 'is'].includes(n))
    expect(ops).toEqual([['gte', ['submitted_at', union.startIso]], ['lt', ['submitted_at', union.endIso]], ['is', ['deleted_at', null]]])
  })

  it('an OLD cell is never dropped (the capped batch loader would drop it)', async () => {
    const rows = [so('s-old', 'sa-1', '2026-04-20T00:00:00Z', 'start')]
    const r = await scanOpenDuties(pagedClient(rows).client, cells, { nowMs: NOW })
    expect(r.status).toBe('ok')
    if (r.status === 'ok') expect(r.cells.get(saLedgerPairKey(cells[0]))!.openDuties.map((d) => d.id)).toEqual(['s-old'])
  })

  it('pages past the 1000-row ceiling and LOSES NO ROW — exact ids, including the final page', async () => {
    // 2,500 Ends and no Starts, each on its own 5 minutes, ALL INSIDE the May cell's window
    // (2026-05-17T00:00Z + i*5min ends 2026-05-25), so every row is an orphan_end of that cell.
    // A fixture outside both candidate windows would make the count assertion below vacuous.
    const base = Date.parse('2026-05-17T00:00:00Z')
    const at = (i: number) => new Date(base + i * 5 * 60_000).toISOString().replace('.000Z', 'Z')
    const ids = Array.from({ length: 2500 }, (_, i) => `x${String(i).padStart(4, '0')}`)
    const rows = ids.map((id, i) => so(id, 'sa-1', at(i), 'end'))
    const { client, requests } = pagedClient(rows)
    const r = await scanOpenDuties(client, cells, { nowMs: NOW })
    if (r.status !== 'ok') throw new Error('expected ok')
    expect(requests.map((q) => q.range![0]).sort((x, y) => x - y)).toEqual([0, 1000, 2000])
    const may = r.cells.get(saLedgerPairKey(cells[1]))!
    expect(may.openDutyCount).toBe(2500)
    expect(may.openDuties.map((d) => d.id).sort()).toEqual(ids)          // exact set: nothing lost, nothing doubled
    expect(may.openDuties.some((d) => d.id === 'x2499')).toBe(true)      // the last row of the final page
    expect(r.cells.get(saLedgerPairKey(cells[0]))!.openDutyCount).toBe(0)
  })

  it('more than 50 SAs are chunked, none lost', async () => {
    const many = manySas(120)
    const rows = many.map((c, i) => so(`s${i}`, c.saId, '2026-05-20T00:00:00Z', 'start'))
    const { client, requests } = pagedClient(rows)
    const r = await scanOpenDuties(client, many, { nowMs: NOW })
    expect(requests.length).toBe(3)
    if (r.status === 'ok') expect([...r.cells.values()].every((c) => c.openDutyCount === 1)).toBe(true)
    else throw new Error('expected ok')
  })

  it('ANY failed request makes the whole scan unavailable — no partial results (a LATER chunk, and a LATER PAGE)', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    // (a) the second of three concurrent chunk requests fails: ordinal 2 was captured at creation
    const laterChunk = pagedClient<SoundoffScanRow>([], { failWhen: (q) => q.ordinal === 2 })
    expect(await scanOpenDuties(laterChunk.client, manySas(120), { nowMs: NOW })).toEqual({ status: 'unavailable' })
    expect(laterChunk.requests.length).toBe(3)   // all three were issued — the failing one was not the last by luck
    // (b) page 2 of a >1000-row chunk fails while page 1 succeeded
    const base = Date.parse('2026-05-17T00:00:00Z')
    const rows = Array.from({ length: 1500 }, (_, i) => so(`y${i}`, 'sa-1', new Date(base + i * 5 * 60_000).toISOString().replace('.000Z', 'Z'), 'end'))
    const laterPage = pagedClient(rows, { failWhen: (q) => q.range?.[0] === 1000 })
    expect(await scanOpenDuties(laterPage.client, cells, { nowMs: NOW })).toEqual({ status: 'unavailable' })
  })

  it('no cells → ok and empty, and no query is issued', async () => {
    const { client, requests } = pagedClient<SoundoffScanRow>([])
    expect(await scanOpenDuties(client, [], { nowMs: NOW })).toEqual({ status: 'ok', cells: new Map() })
    expect(requests.length).toBe(0)
  })

  it('a bug in the PURE scan throws — it is never reported as "unavailable" (only reads are guarded)', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    core.throwIt = true
    const rows = [so('s1', 'sa-1', '2026-05-20T00:00:00Z', 'start')]
    await expect(scanOpenDuties(pagedClient(rows).client, cells, { nowMs: NOW })).rejects.toThrow('core bug')
  })
})
