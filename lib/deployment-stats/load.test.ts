import { describe, it, expect, vi, beforeEach } from 'vitest'

// D10 (design 2026-10-30): the new code deploys BEFORE the migration is applied, so every reader must work
// on the OLD schema (no `estimated` column, no `deployment_stat_import_state` table) and on the new one.
// PostgREST reports a missing column as PGRST204 and a missing table as PGRST205 (Postgres: 42703 / 42P01).
// The fake server client below answers per (table, select list) so each test scripts one schema state.

type Reply = { data: unknown[] | null; error: { code?: string; message?: string } | null; status?: number }
type Call = { table: string; select: string; filters: Array<[string, ...unknown[]]> }

const h = vi.hoisted(() => ({
  calls: [] as Call[],
  respond: (() => ({ data: [], error: null })) as (call: Call) => Reply,
}))

vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    from: (table: string) => {
      const call: Call = { table, select: '', filters: [] }
      const q: Record<string, unknown> = {}
      q.select = (s: string) => { call.select = s; return q }
      for (const m of ['gte', 'lte', 'in', 'eq', 'order']) {
        q[m] = (...args: unknown[]) => { call.filters.push([m, ...args]); return q }
      }
      q.range = () => {
        h.calls.push(call)
        const r = h.respond(call)
        return Promise.resolve({ status: 200, ...r })
      }
      return q
    },
  }),
}))

import { loadStats, loadImportState } from './load'

const PGRST204 = { code: 'PGRST204', message: "Could not find the 'estimated' column of 'deployment_stat_daily' in the schema cache" }
const PGRST205 = { code: 'PGRST205', message: "Could not find the table 'public.deployment_stat_import_state' in the schema cache" }

const ARGS = { from: '2026-10-01', to: '2026-10-07', metricKeys: ['movement_in'] }

beforeEach(() => {
  h.calls = []
  h.respond = () => ({ data: [], error: null })
})

describe('loadStats — per-detachment loan rows (#1906, h23)', () => {
  const LOAN_ROWS = [
    { day: '2026-10-01', metric_key: 'loans_started', dim: 'total', value: 3, estimated: 0, source: 'app' },
    { day: '2026-10-01', metric_key: 'loans_started', dim: 'det:11111111-1111-4111-8111-111111111111', value: 2, estimated: 0, source: 'app' },
    { day: '2026-10-01', metric_key: 'loans_returned', dim: 'det:none', value: 1, estimated: 0, source: 'app' },
    { day: '2026-10-01', metric_key: 'loans_returned', dim: 'total', value: 1, estimated: 0, source: 'app' },
    { day: '2026-10-01', metric_key: 'movement_in', dim: 'det:keep-me', value: 5, estimated: 0, source: 'app' }, // another metric: never touched
  ]
  const ARGS_LOANS = { from: '2026-10-01', to: '2026-10-07', metricKeys: ['loans_started', 'loans_returned', 'movement_in'] }

  it('drops the det: loan rows by default, whatever the metric keys, and keeps totals and other metrics', async () => {
    h.respond = () => ({ data: LOAN_ROWS, error: null })
    const rows = await loadStats(ARGS_LOANS)
    expect(rows.map((r) => [r.metric_key, r.dim])).toEqual([
      ['loans_started', 'total'], ['loans_returned', 'total'], ['movement_in', 'det:keep-me'],
    ])
    expect((await loadStats({ from: '2026-10-01', to: '2026-10-07' })).some((r) => r.dim.startsWith('det:') && r.metric_key !== 'movement_in')).toBe(false)
  })

  it('includeLoanDetRows: true (the Movements page) keeps them', async () => {
    h.respond = () => ({ data: LOAN_ROWS, error: null })
    const rows = await loadStats({ ...ARGS_LOANS, includeLoanDetRows: true })
    expect(rows).toHaveLength(5)
    expect(rows.filter((r) => r.metric_key.startsWith('loans_') && r.dim.startsWith('det:'))).toHaveLength(2)
  })

  it('the old-schema retry strips the same way', async () => {
    h.respond = (call) => call.select.includes('estimated')
      ? { data: null, error: PGRST204 }
      : { data: LOAN_ROWS.map(({ estimated: _e, ...r }) => r), error: null }
    expect((await loadStats(ARGS_LOANS)).map((r) => r.dim)).toEqual(['total', 'total', 'det:keep-me'])
    expect(await loadStats({ ...ARGS_LOANS, includeLoanDetRows: true })).toHaveLength(5)
  })
})

describe('loadStats — new schema (estimated column present)', () => {
  it('selects estimated and coerces numeric strings, like value', async () => {
    h.respond = () => ({
      data: [
        { day: '2026-10-01', metric_key: 'movement_in', dim: 'total', value: '6.8', estimated: '4.8', source: 'app' },
        { day: '2026-10-02', metric_key: 'movement_in', dim: 'total', value: 2, estimated: 0, source: 'app' },
      ],
      error: null,
    })
    const rows = await loadStats(ARGS)
    expect(h.calls).toHaveLength(1)
    expect(h.calls[0].select).toContain('estimated')
    expect(rows).toEqual([
      { day: '2026-10-01', metric_key: 'movement_in', dim: 'total', value: 6.8, estimated: 4.8, source: 'app' },
      { day: '2026-10-02', metric_key: 'movement_in', dim: 'total', value: 2, estimated: 0, source: 'app' },
    ])
  })

  it('reads a null estimated as 0 (exact)', async () => {
    h.respond = () => ({
      data: [{ day: '2026-10-01', metric_key: 'movement_in', dim: 'total', value: '1', estimated: null, source: 'app' }],
      error: null,
    })
    const rows = await loadStats(ARGS)
    expect(rows[0].estimated).toBe(0)
  })
})

describe('loadStats — old schema (no estimated column)', () => {
  // The old table answers the query WITH `estimated` with an error and the retry WITHOUT it with rows.
  function oldSchema(code: string, message?: string) {
    h.respond = (call) =>
      call.select.includes('estimated')
        ? { data: null, error: { code, message } }
        : {
            data: [{ day: '2026-10-01', metric_key: 'movement_in', dim: 'total', value: '3', source: 'app' }],
            error: null,
          }
  }

  it.each([
    ['PostgREST PGRST204', 'PGRST204'],
    ['Postgres 42703', '42703'],
  ])('retries once without estimated on %s and returns estimated: 0', async (_label, code) => {
    oldSchema(code, PGRST204.message)
    const rows = await loadStats(ARGS)
    expect(h.calls).toHaveLength(2)
    expect(h.calls[0].select).toContain('estimated')
    expect(h.calls[1].select).not.toContain('estimated')
    // the retry keeps every filter of the first attempt
    expect(h.calls[1].filters).toEqual(h.calls[0].filters)
    expect(rows).toEqual([
      { day: '2026-10-01', metric_key: 'movement_in', dim: 'total', value: 3, estimated: 0, source: 'app' },
    ])
  })

  it('still throws when the retry fails too (the column was not the problem)', async () => {
    h.respond = () => ({ data: null, error: PGRST204 })
    await expect(loadStats(ARGS)).rejects.toThrow()
    expect(h.calls).toHaveLength(2)
  })
})

describe('loadStats — other failures are not swallowed', () => {
  it.each([['PGRST301'], ['42501'], ['57014']])('throws on %s without retrying', async (code) => {
    h.respond = () => ({ data: null, error: { code, message: 'boom' } })
    await expect(loadStats(ARGS)).rejects.toMatchObject({ code })
    expect(h.calls).toHaveLength(1)
  })

  it('throws on an error with no code', async () => {
    h.respond = () => ({ data: null, error: { message: 'fetch failed' } })
    await expect(loadStats(ARGS)).rejects.toThrow('fetch failed')
    expect(h.calls).toHaveLength(1)
  })
})

describe('loadImportState', () => {
  it('reads the table for the range, ordered by day, and projects only the UI fields', async () => {
    h.respond = () => ({
      data: [
        {
          day: '2026-10-01', awaiting: false, run_day: '2026-10-05', window_start: '2026-09-29',
          batch_events: '72', batch_returns: 9, computed_at: '2026-10-30T01:00:00Z', stray: 'x',
        },
        { day: '2026-10-06', awaiting: true, run_day: null, window_start: null, batch_events: null, batch_returns: null, computed_at: 'z' },
      ],
      error: null,
    })
    const rows = await loadImportState('2026-10-01', '2026-10-07')
    expect(h.calls).toHaveLength(1)
    expect(h.calls[0].table).toBe('deployment_stat_import_state')
    expect(h.calls[0].filters).toEqual(
      expect.arrayContaining([
        ['gte', 'day', '2026-10-01'],
        ['lte', 'day', '2026-10-07'],
        ['order', 'day', { ascending: true }],
      ]),
    )
    expect(rows).toEqual([
      { day: '2026-10-01', awaiting: false, run_day: '2026-10-05', window_start: '2026-09-29', batch_events: 72, batch_returns: 9 },
      { day: '2026-10-06', awaiting: true, run_day: null, window_start: null, batch_events: null, batch_returns: null },
    ])
    expect(Object.keys(rows[0]).sort()).toEqual(
      ['awaiting', 'batch_events', 'batch_returns', 'day', 'run_day', 'window_start'],
    )
  })

  it.each([
    ['PostgREST PGRST205', 'PGRST205'],
    ['Postgres 42P01', '42P01'],
  ])('returns [] when the table does not exist yet (%s)', async (_label, code) => {
    h.respond = () => ({ data: null, error: { code, message: PGRST205.message } })
    await expect(loadImportState('2026-10-01', '2026-10-07')).resolves.toEqual([])
    expect(h.calls).toHaveLength(1)
  })

  it.each([['PGRST204'], ['42501'], ['PGRST301']])('throws on any other error (%s)', async (code) => {
    h.respond = () => ({ data: null, error: { code, message: 'boom' } })
    await expect(loadImportState('2026-10-01', '2026-10-07')).rejects.toMatchObject({ code })
  })

  it('returns [] for an empty table', async () => {
    h.respond = () => ({ data: [], error: null })
    await expect(loadImportState('2026-10-01', '2026-10-07')).resolves.toEqual([])
  })
})
