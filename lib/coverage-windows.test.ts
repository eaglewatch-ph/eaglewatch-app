// loadViewerCoverageWindows: an optional date-overlap filter bounds the read (#2172). A window overlaps [from, to] when it starts on or
// before `to` and ends on or after `from` (the shape lib/dar-scope.ts uses); without bounds the read is the whole non-revoked history.
import { describe, it, expect, vi } from 'vitest'

vi.mock('server-only', () => ({}))

import { loadViewerCoverageWindows } from './coverage-windows'

function fakeSupabase(rows: unknown[]) {
  const calls: Array<[string, ...unknown[]]> = []
  const q: Record<string, unknown> = {}
  for (const m of ['select', 'is', 'lte', 'gte', 'order']) q[m] = (...a: unknown[]) => { calls.push([m, ...a]); return q }
  q.range = async () => ({ data: rows, error: null, status: 200 })
  return { calls, client: { from: () => q } }
}

const mine = { id: 'c1', detachment_id: 'det-1', covering_from: '2026-11-01', covering_until: '2026-11-10', employees: { user_id: 'u1', linked_user_ids: [] } }

describe('loadViewerCoverageWindows', () => {
  it('without bounds: no date filter (whole non-revoked history), own windows only', async () => {
    const { calls, client } = fakeSupabase([mine, { ...mine, id: 'c2', employees: { user_id: 'u9', linked_user_ids: [] } }])
    const res = await loadViewerCoverageWindows(client, 'u1')
    expect(res).toEqual({ ok: true, windows: [{ detachmentId: 'det-1', from: '2026-11-01', until: '2026-11-10' }] })
    expect(calls.some(([m]) => m === 'lte' || m === 'gte')).toBe(false)
  })

  it('with a period: window starts on/before its end and ends on/after its start', async () => {
    const { calls, client } = fakeSupabase([mine])
    await loadViewerCoverageWindows(client, 'u1', { from: '2026-11-05', to: '2026-11-20' })
    expect(calls).toContainEqual(['lte', 'covering_from', '2026-11-20'])
    expect(calls).toContainEqual(['gte', 'covering_until', '2026-11-05'])
  })

  it('a one-sided bound filters one side only', async () => {
    const { calls, client } = fakeSupabase([mine])
    await loadViewerCoverageWindows(client, 'u1', { from: '2026-11-05' })
    expect(calls.filter(([m]) => m === 'lte')).toHaveLength(0)
    expect(calls).toContainEqual(['gte', 'covering_until', '2026-11-05'])
  })
})
