import { describe, it, expect, vi, beforeEach } from 'vitest'

const h = vi.hoisted(() => ({ logRows: [] as unknown[] }))

vi.mock('@/lib/admin-rbac/access', () => ({
  getAdminAccess: async () => ({ isAdmin: true }),
  canViewSection: () => true,
}))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    from: (table: string) => {
      const rows = table === 'store_group_renumber_log' ? h.logRows : []
      const q: any = {
        select: () => q, eq: () => q, not: () => q, order: () => q, in: () => q, limit: () => q, range: () => q,
        then: (res: (r: unknown) => unknown) => Promise.resolve({ data: rows, error: null }).then(res),
      }
      return q
    },
  }),
}))

import { loadGroupHistory } from '../history-actions'
import { HISTORY_ROW_CAP } from '../history'

// Newest first, like the query. Run `n` has `perRun` rows, ids descending.
function logRows(runs: number, perRun: number) {
  const out: unknown[] = []
  let id = runs * perRun
  for (let r = runs; r >= 1; r--) {
    for (let k = 0; k < perRun; k++) {
      out.push({
        id: id--, run_id: `run-${r}`, kind: 'branch', detachment_id: null, old_detachment_id: null, old_group: 1, new_group: 2,
        old_name: null, new_name: null, trigger_source: 'rpc:move', actor: null, created_at: '2026-10-06T01:00:00Z',
      })
    }
  }
  return out
}

describe('loadGroupHistory — the 300-row cap', () => {
  beforeEach(() => { h.logRows = [] })

  it('under the cap: every run is returned and truncated is false', async () => {
    h.logRows = logRows(3, 10)
    const r = await loadGroupHistory('ps')
    expect(r).toMatchObject({ ok: true, truncated: false })
    if (!('ok' in r)) throw new Error('unreachable')
    expect(r.runs.map((x) => x.runId)).toEqual(['run-3', 'run-2', 'run-1'])
  })

  it('at the cap: truncated is true and the oldest (possibly partial) run is dropped', async () => {
    expect(HISTORY_ROW_CAP).toBe(300)
    h.logRows = logRows(30, 10)   // exactly 300 rows
    const r = await loadGroupHistory('ps')
    expect(r).toMatchObject({ ok: true, truncated: true })
    if (!('ok' in r)) throw new Error('unreachable')
    expect(r.runs).toHaveLength(29)
    expect(r.runs.map((x) => x.runId)).not.toContain('run-1')
    expect(r.runs[0].runId).toBe('run-30')
  })

  it('at the cap with a single huge run: keeps it rather than showing nothing', async () => {
    h.logRows = logRows(1, 300)
    const r = await loadGroupHistory('ps')
    expect(r).toMatchObject({ ok: true, truncated: true })
    if (!('ok' in r)) throw new Error('unreachable')
    expect(r.runs).toHaveLength(1)
  })
})
