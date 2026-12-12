import { describe, it, expect, vi } from 'vitest'

vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: vi.fn() }))
vi.mock('@/lib/datetime/request-now', () => ({ getRequestTodayPHT: () => '2026-10-14' }))

import { loadAuthorizedGuardsToday } from '../public-feed'
import type { PoolMemberRow } from '@/lib/detachments/pools'

const DAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'] as const
function line(detId: string, ds: number): Record<string, unknown> {
  const row: Record<string, unknown> = { detachment_id: detId, post_type: 'permanent', request_type: 'increase', start_date: '2020-01-01', end_date: null }
  for (const d of DAYS) { row[`${d}_ds_count`] = ds; row[`${d}_ns_count`] = 0 }
  return row
}
const det = (id: string): PoolMemberRow => ({ id, name: id, parent_detachment_id: null, status: 'operational', end_date: null, ds_count: null, ns_count: null, start_date: null, reliever_ratio: null })

/** A fake idof_entries table served through select().in().lte().or().order().range() (what selectAllInChunks drives).
 *  The date-free permanent-coverage read (loadPermanentCoverage: select().eq('post_type').in().range()) is served from the same
 *  rows but kept out of `log`, which describes the today-filtered line read only. */
function fakeAdmin(rows: Record<string, unknown>[], opts: { failOnPage?: number; coverageRows?: Record<string, unknown>[] } = {}) {
  const log = { selects: [] as string[], ins: [] as string[][], ranges: [] as [number, number][], filters: [] as string[] }
  let page = 0
  const admin = {
    from: (table: string) => {
      expect(table).toBe('idof_entries')
      let ids: string[] = []
      let cols = ''
      let coverage = false
      const b: Record<string, unknown> = {}
      b.select = (c: string) => { cols = c; return b }
      b.eq = () => { coverage = true; return b }
      b.in = (_c: string, chunk: string[]) => { ids = chunk; return b }
      b.lte = (c: string, v: string) => { log.filters.push(`lte:${c}:${v}`); return b }
      b.or = (expr: string) => { log.filters.push(`or:${expr}`); return b }
      b.order = () => b
      b.range = async (from: number, to: number) => {
        if (coverage) return { data: (opts.coverageRows ?? rows).filter((r) => ids.includes(r.detachment_id as string)).slice(from, to + 1), error: null }
        log.selects.push(cols)
        log.ins.push(ids)
        log.ranges.push([from, to])
        if (opts.failOnPage !== undefined && page++ === opts.failOnPage) return { data: null, error: { message: 'boom' } }
        return { data: rows.filter((r) => ids.includes(r.detachment_id as string)).slice(from, to + 1), error: null }
      }
      return b
    },
  }
  return { admin, log }
}

describe('loadAuthorizedGuardsToday (public showcase "guards deployed")', () => {
  it('pages each id chunk to completion: 1,100 lines for one detachment are all summed, not the first 1,000', async () => {
    const lines = Array.from({ length: 1100 }, () => line('a', 1))
    const { admin, log } = fakeAdmin(lines)
    const total = await loadAuthorizedGuardsToday(admin as never, [det('a')])
    expect(total).toBe(1100)
    expect(log.ranges).toEqual([[0, 999], [1000, 1999]])
  })

  it('chunks the detachment ids at 50 per request', async () => {
    const dets = Array.from({ length: 120 }, (_, i) => det(`d${i}`))
    const { admin, log } = fakeAdmin(dets.map((d) => line(d.id, 1)))
    expect(await loadAuthorizedGuardsToday(admin as never, dets)).toBe(120)
    expect(log.ins.map((c) => c.length)).toEqual([50, 50, 20])
  })

  it('reads only the columns the pure code uses, for lines effective today', async () => {
    const { admin, log } = fakeAdmin([line('a', 2)])
    await loadAuthorizedGuardsToday(admin as never, [det('a')])
    expect(log.selects[0]).not.toContain('*')
    for (const col of ['detachment_id', 'post_type', 'request_type', 'start_date', 'end_date', 'mon_ds_count', 'sat_ns_count']) {
      expect(log.selects[0]).toContain(col)
    }
    expect(log.filters).toEqual(['lte:start_date:2026-10-14', 'or:end_date.is.null,end_date.gte.2026-10-14'])
  })

  it('a failed read rejects: the figure is never a short, partial sum', async () => {
    const { admin } = fakeAdmin([line('a', 2)], { failOnPage: 0 })
    await expect(loadAuthorizedGuardsToday(admin as never, [det('a')])).rejects.toThrow(/idof/i)
  })

  it('a failure on a LATER page also rejects', async () => {
    const lines = Array.from({ length: 1100 }, () => line('a', 1))
    const { admin } = fakeAdmin(lines, { failOnPage: 1 })
    await expect(loadAuthorizedGuardsToday(admin as never, [det('a')])).rejects.toThrow(/idof/i)
  })

  // Catches (#2336): the date-filtered read dropping an ENDED permanent row, so the store looked uncovered and its stale saved
  // ds=3 was published as guards deployed. The date-free coverage read must keep it covered (0), not 3.
  it('a store whose only permanent IDOF ENDED reads 0, not its saved ds=3 (loader level)', async () => {
    const { admin } = fakeAdmin([], { coverageRows: [line('a', 1)] })
    expect(await loadAuthorizedGuardsToday(admin as never, [{ ...det('a'), ds_count: 3 }])).toBe(0)
  })

  it('an uncovered saved-count store publishes its saved count', async () => {
    const { admin } = fakeAdmin([])
    expect(await loadAuthorizedGuardsToday(admin as never, [{ ...det('a'), ds_count: 3 }])).toBe(3)
  })

  it('no detachments, no reads', async () => {
    const { admin, log } = fakeAdmin([])
    expect(await loadAuthorizedGuardsToday(admin as never, [])).toBe(0)
    expect(log.ranges).toEqual([])
  })
})
