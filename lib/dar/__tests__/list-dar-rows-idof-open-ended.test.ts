// The DAR list reads IDOFs covering the date. An open-ended IDOF (end_date IS NULL) covers every
// date from its start_date, so the read must keep it. A plain `.gte('end_date', date)` drops it,
// leaving the post with 0 authorized and a false "Overshoot blocked".
import { describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => ({ rpc: vi.fn() }) }))
vi.mock('@/lib/datetime/request-now', () => ({ getRequestTodayPHT: () => '2026-10-08' }))

const DATE = '2026-10-08' // a Thursday
const DET = { id: 'd1', name: 'Store One', batch_id: null, is_dar_enabled: true, dar_owns_hours_from: null, client_id: null, duty_ds_start: null, duty_ns_start: null, store_group: null, clients: null }
const POST = { id: 'p1', detachment_id: 'd1', post_code: 'P1', post_name: 'Main gate', command_role: null, days_active: ['thursday'], shift_filter: 'BOTH', post_type: 'permanent' }
const idof = (over: Record<string, unknown>) => ({
  // id: the list also reads every permanent row date-free and dedupes it against the date-filtered read by id.
  id: 'i1', detachment_id: 'd1', post_type: 'permanent', request_type: 'increase', start_date: '2026-01-01', end_date: null,
  thu_ds_count: 1, thu_ns_count: 1, ...over,
})

let idofTable: Array<Record<string, unknown>> = []

// Tiny PostgREST stand-in: idof_entries honours lte/gte/or on the date columns so the test sees
// whatever the loader's filter would really return. Every other read resolves to fixed rows.
function chain(table: string): unknown {
  const preds: Array<(r: Record<string, unknown>) => boolean> = []
  const rowsFor = () => {
    if (table === 'detachments') return [DET]
    if (table === 'detachment_posts') return [POST]
    if (table === 'idof_entries') return idofTable.filter(r => preds.every(p => p(r)))
    return []
  }
  const q: unknown = new Proxy(function () {}, {
    get(_t, prop) {
      if (prop === 'then') return (resolve: (v: unknown) => void) => resolve({ data: rowsFor(), error: null })
      if (prop === 'lte') return (col: string, v: string) => { preds.push(r => r[col] != null && (r[col] as string) <= v); return q }
      if (prop === 'gte') return (col: string, v: string) => { preds.push(r => r[col] != null && (r[col] as string) >= v); return q }
      if (prop === 'or') {
        return (expr: string) => {
          const parts = expr.split(',').map(s => s.split('.'))
          preds.push(r => parts.some(([col, op, val]) =>
            op === 'is' ? r[col] == null : op === 'gte' ? r[col] != null && (r[col] as string) >= val : false))
          return q
        }
      }
      return () => q
    },
  })
  return q
}
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({ from: (t: string) => chain(t), rpc: () => Promise.resolve({ data: [], error: null }) }),
}))

import { listDarRows } from '@/lib/dar/list-dar-rows'

async function mismatch() {
  const rows = await listDarRows({ date: DATE, today: DATE, enrollmentFilter: 'enrolled-only' })
  expect(rows).toHaveLength(1)
  return rows[0]
}

describe('listDarRows — IDOF validity window', () => {
  it('counts an open-ended IDOF (end_date null): one post vs one authorized is a match, not overshoot', async () => {
    idofTable = [idof({ end_date: null })]
    const r = await mismatch()
    expect(r.mismatch_ds).toBe('match')
    expect(r.mismatch_ns).toBe('match')
    expect(r.dar_status).not.toBe('overshoot_blocked')
  })

  it('counts an IDOF ending on the date', async () => {
    idofTable = [idof({ end_date: DATE })]
    expect((await mismatch()).mismatch_ds).toBe('match')
  })

  it('counts an IDOF ending after the date', async () => {
    idofTable = [idof({ end_date: '2026-12-31' })]
    expect((await mismatch()).mismatch_ds).toBe('match')
  })

  it('excludes an IDOF that ended before the date (post is then unauthorized)', async () => {
    idofTable = [idof({ end_date: '2026-10-07' })]
    expect((await mismatch()).mismatch_ds).toBe('overshoot')
  })
})
