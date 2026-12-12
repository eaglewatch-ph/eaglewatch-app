import { beforeEach, describe, expect, it, vi } from 'vitest'

const selects: string[] = []
const outcomes: Array<{ reject: unknown } | { rows: unknown[] }> = []
vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn(async () => ({
    from: () => ({ select: (cols: string) => { selects.push(cols); const q = { gte: () => q, lte: () => q }; return q } }),
  })),
}))
vi.mock('@/lib/dashboard/fetch-all-rows', () => ({
  fetchAllRows: vi.fn(async (build: () => unknown) => {
    build()
    const o = outcomes.shift()!
    if ('reject' in o) throw o.reject
    return o.rows
  }),
}))
import { loadImportState } from './load'

const ROW = { day: '2026-10-28', awaiting: false, run_day: '2026-10-28', window_start: null, batch_events: '72', batch_returns: '41' }

describe('loadImportState run-span columns (the app deploys before the migration)', () => {
  beforeEach(() => { selects.length = 0; outcomes.length = 0 })

  it('projects the span when the columns exist', async () => {
    outcomes.push({ rows: [{ ...ROW, run_span_start: 'S', run_span_end: 'E' }] })
    const [r] = await loadImportState('2026-10-28', '2026-10-28')
    expect(selects[0]).toContain('run_span_start, run_span_end')
    expect(r).toMatchObject({ run_span_start: 'S', run_span_end: 'E', batch_returns: 41 })
  })
  it.each(['42703', 'PGRST204'])('falls back to the select without the span when the column is missing (%s)', async (code) => {
    // Window columns are dropped first (read 2), then the span too (read 3): a database with neither group.
    outcomes.push({ reject: { code } }, { reject: { code } }, { rows: [ROW] })
    const [r] = await loadImportState('2026-10-28', '2026-10-28')
    expect(selects).toHaveLength(3)
    expect(selects[2]).not.toContain('run_span')
    expect(selects[2]).not.toContain('window_end')
    expect(r).not.toHaveProperty('run_span_start')
    expect(r.batch_returns).toBe(41)
  })
  it('projects the window end and first run day when the columns exist', async () => {
    outcomes.push({ rows: [{ ...ROW, run_span_start: 'S', run_span_end: 'E', window_end: '2026-10-27', first_run_day: '2026-10-27' }] })
    const [r] = await loadImportState('2026-10-28', '2026-10-28')
    expect(selects[0]).toContain('window_end, first_run_day')
    expect(r).toMatchObject({ window_end: '2026-10-27', first_run_day: '2026-10-27', run_span_start: 'S' })
  })
  it('leaves the window fields off a row that has none yet (column added, day not recomputed)', async () => {
    outcomes.push({ rows: [{ ...ROW, window_end: null, first_run_day: null }] })
    const [r] = await loadImportState('2026-10-28', '2026-10-28')
    expect(r).not.toHaveProperty('window_end')
    expect(r).not.toHaveProperty('first_run_day')
  })
  it.each(['42703', 'PGRST204'])('retries without ONLY the window columns, keeping the span (%s)', async (code) => {
    outcomes.push({ reject: { code } }, { rows: [{ ...ROW, run_span_start: 'S', run_span_end: 'E' }] })
    const [r] = await loadImportState('2026-10-28', '2026-10-28')
    expect(selects).toHaveLength(2)
    expect(selects[1]).toContain('run_span_start, run_span_end')
    expect(selects[1]).not.toContain('window_end')
    expect(selects[1]).not.toContain('first_run_day')
    expect(r).toMatchObject({ run_span_start: 'S' })
    expect(r).not.toHaveProperty('window_end')
  })
  it('a missing table still reads as no markers; any other error still throws', async () => {
    outcomes.push({ reject: { code: '42P01' } })
    await expect(loadImportState('a', 'b')).resolves.toEqual([])
    outcomes.push({ reject: { code: '57014' } })
    await expect(loadImportState('a', 'b')).rejects.toMatchObject({ code: '57014' })
  })
})
