import { describe, it, expect, vi } from 'vitest'

vi.mock('server-only', () => ({}))
import { loadUnmannedGaps } from '@/lib/unmanned/load-gaps'

type Row = Record<string, unknown>

// Chainable fake: .in(col, vals) / .eq(col, v) filter the table rows; .range() pages; everything else is a no-op.
function fakeSb(tables: Record<string, Row[]>) {
  return {
    from: (table: string) => {
      let rows = tables[table] ?? []
      const q: Record<string, unknown> = {}
      for (const m of ['select', 'order', 'gte', 'lte']) q[m] = () => q
      q.in = (c: string, vs: unknown[]) => { rows = rows.filter((r) => !(c in r) || vs.includes(r[c])); return q }
      q.eq = (c: string, v: unknown) => { rows = rows.filter((r) => r[c] === v); return q }
      q.range = async (a: number, b: number) => ({ data: rows.slice(a, b + 1), error: null, status: 200 })
      return q
    },
  }
}

describe('loadUnmannedGaps with saved-count stores', () => {
  // Catches (Codex P1-3): the IDOF read starts from idof_entries, so a store with ZERO IDOF rows and zero DTR rows was
  // invisible to the loader and its saved-count post never became a gap (page and nightly job alike).
  it('finds an active saved-count store with ZERO idof rows and zero DTR rows', async () => {
    const sb = fakeSb({
      idof_entries: [],
      dtr_entries: [],
      detachments: [{ id: 'd1', client_id: 'c1', ds_count: 1, ns_count: 0, status: 'operational' }],
    })
    const gaps = await loadUnmannedGaps(sb, { scope: { mode: 'dets', detIds: ['d1'] }, detachmentIds: ['d1'], from: '2026-11-16', to: '2026-11-16' })
    expect(gaps).toEqual([{ detachmentId: 'd1', workDate: '2026-11-16', shift: 'DS', expectedCount: 1, actualCount: 0 }])
  })

  // Catches (#2386): the loader dropping start_date from its detachment read, so a store created mid-window gets gap rows
  // for days before it existed.
  it('files no gap before the saved-count store start date', async () => {
    const sb = fakeSb({
      idof_entries: [],
      dtr_entries: [],
      detachments: [{ id: 'd1', client_id: 'c1', ds_count: 1, ns_count: 0, status: 'operational', start_date: '2026-11-17' }],
    })
    const gaps = await loadUnmannedGaps(sb, { scope: { mode: 'dets', detIds: ['d1'] }, detachmentIds: ['d1'], from: '2026-11-16', to: '2026-11-17' })
    expect(gaps).toEqual([{ detachmentId: 'd1', workDate: '2026-11-17', shift: 'DS', expectedCount: 1, actualCount: 0 }])
  })

  // Catches: a terminated store with a stale saved count reviving as an unmanned gap.
  it('files no gap for a terminated store with a saved count', async () => {
    const sb = fakeSb({
      idof_entries: [],
      dtr_entries: [],
      detachments: [{ id: 'd1', client_id: 'c1', ds_count: 1, ns_count: 0, status: 'terminated' }],
    })
    expect(await loadUnmannedGaps(sb, { scope: { mode: 'dets', detIds: ['d1'] }, detachmentIds: ['d1'], from: '2026-11-16', to: '2026-11-16' })).toEqual([])
  })
})
