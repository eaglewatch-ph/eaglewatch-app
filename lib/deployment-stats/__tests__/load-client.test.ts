import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'

// A cron has no cookies and no request: the loaders must read through the client they are given and never create
// the cookie client or read the request clock.
const createClient = vi.fn(async () => {
  throw new Error('createClient must not be called when a client is passed')
})
vi.mock('@/lib/supabase/server', () => ({ createClient: () => createClient() }))
const getRequestTodayPHT = vi.fn((): string => {
  throw new Error('getRequestTodayPHT must not be read when `today` is passed')
})
vi.mock('@/lib/datetime/request-now', () => ({ getRequestTodayPHT: () => getRequestTodayPHT() }))

import { loadImportState, loadStats } from '../load'
import { loadKpiAppFill } from '../kpi-fill-load'

type Outcome = { data?: unknown[] | null; error?: { code?: string; message?: string } | null }

/** A fake client: every `from(table)` read pops the next outcome queued for that table; `rpc` pops from 'rpc:<fn>'. */
function fakeClient(queues: Record<string, Outcome[]>) {
  const seen: Array<{ table: string; select: string }> = []
  const next = (key: string): Outcome => {
    const o = queues[key]?.shift()
    if (!o) return { data: [] }
    return o
  }
  const sb = {
    from(table: string) {
      const rec = { table, select: '' }
      seen.push(rec)
      const q: Record<string, unknown> = {}
      for (const m of ['gte', 'lte', 'order', 'in']) q[m] = () => q
      q.select = (cols: string) => { rec.select = cols; return q }
      q.range = async () => ({ ...next(table), status: 200 })
      return q
    },
    async rpc(fn: string) {
      return next(`rpc:${fn}`)
    },
  }
  return { sb: sb as unknown as SupabaseClient, seen }
}

const DAILY = { day: '2026-11-02', metric_key: 'resigned', dim: 'total', value: '3', estimated: '0.5', source: 'app' }
const STATE = { day: '2026-11-02', awaiting: false, run_day: '2026-11-03', window_start: null, batch_events: '4', batch_returns: null }

beforeEach(() => {
  createClient.mockClear()
  getRequestTodayPHT.mockClear()
})

describe('loadStats with a passed client', () => {
  it('uses the passed client and never creates a cookie client', async () => {
    const { sb } = fakeClient({ deployment_stat_daily: [{ data: [DAILY] }] })
    const rows = await loadStats({ from: '2026-11-02', to: '2026-11-02' }, sb)
    expect(rows).toEqual([{ day: '2026-11-02', metric_key: 'resigned', dim: 'total', value: 3, estimated: 0.5, source: 'app' }])
    expect(createClient).not.toHaveBeenCalled()
  })

  it('the old-schema retry (missing `estimated` column) also goes through the passed client', async () => {
    const { sb, seen } = fakeClient({
      deployment_stat_daily: [{ error: { code: '42703' } }, { data: [{ ...DAILY, estimated: undefined }] }],
    })
    const rows = await loadStats({ from: '2026-11-02', to: '2026-11-02' }, sb)
    expect(seen).toHaveLength(2)
    expect(seen[0].select).toContain('estimated')
    expect(seen[1].select).not.toContain('estimated')
    expect(rows[0]).toMatchObject({ value: 3, estimated: 0 })
    expect(createClient).not.toHaveBeenCalled()
  })

  it('without a client it still creates the cookie client (today\'s behaviour)', async () => {
    await expect(loadStats({ from: '2026-11-02', to: '2026-11-02' })).rejects.toThrow('createClient must not be called')
    expect(createClient).toHaveBeenCalledTimes(1)
  })
})

describe('loadImportState with a passed client', () => {
  it('uses the passed client and never creates a cookie client', async () => {
    const { sb } = fakeClient({ deployment_stat_import_state: [{ data: [STATE] }] })
    const rows = await loadImportState('2026-11-02', '2026-11-02', sb)
    expect(rows).toMatchObject([{ day: '2026-11-02', awaiting: false, batch_events: 4 }])
    expect(createClient).not.toHaveBeenCalled()
  })

  it('the MISSING_COLUMN retry runs on the passed client: first read 42703, second returns rows', async () => {
    const { sb, seen } = fakeClient({
      deployment_stat_import_state: [{ error: { code: '42703' } }, { data: [STATE] }],
    })
    const rows = await loadImportState('2026-11-02', '2026-11-02', sb)
    expect(seen).toHaveLength(2)
    expect(seen[0].select).toContain('run_span_start')
    expect(seen[0].select).toContain('window_end')
    expect(seen[1].select).not.toContain('window_end')
    expect(rows).toHaveLength(1)
    expect(createClient).not.toHaveBeenCalled()
  })

  it('a missing table still reads as no state, through the passed client', async () => {
    const { sb } = fakeClient({ deployment_stat_import_state: [{ error: { code: '42P01' } }] })
    expect(await loadImportState('2026-11-02', '2026-11-02', sb)).toEqual([])
    expect(createClient).not.toHaveBeenCalled()
  })
})

describe('loadKpiAppFill with a passed client and day', () => {
  const quiet = () => vi.spyOn(console, 'error').mockImplementation(() => {})

  it('reads every source through the passed client and uses the passed `today` (no request clock)', async () => {
    const { sb, seen } = fakeClient({ 'rpc:doc201_expired_history': [{ data: [] }] })
    const fill = await loadKpiAppFill(sb, '2026-11-09')
    expect(fill.mtdMonth).toBe('2026-11')
    expect(fill.lastElapsedMonth).toBe('2026-10')
    expect(fill.partial).toBe(false)
    expect(seen.map((s) => s.table).sort()).toEqual(['deployment_stat_daily', 'deployment_stat_import_state', 'idof_entries'])
    expect(createClient).not.toHaveBeenCalled()
    expect(getRequestTodayPHT).not.toHaveBeenCalled()
  })

  it('a failed expired-documents read marks the fill partial (and still returns it)', async () => {
    const spy = quiet()
    const { sb } = fakeClient({ 'rpc:doc201_expired_history': [{ data: null, error: { message: 'boom' } }] })
    const fill = await loadKpiAppFill(sb, '2026-11-09')
    expect(fill.partial).toBe(true)
    expect(fill.mtdMonth).toBe('2026-11')
    spy.mockRestore()
  })

  it('a thrown expired-documents read also marks the fill partial', async () => {
    const spy = quiet()
    const { sb } = fakeClient({})
    ;(sb as unknown as { rpc: () => Promise<never> }).rpc = async () => { throw new Error('network') }
    expect((await loadKpiAppFill(sb, '2026-11-09')).partial).toBe(true)
    spy.mockRestore()
  })
})
