import { beforeEach, describe, expect, it, vi } from 'vitest'
import { snapshotRecertCompliance, loadComplianceTrend, loadRecertThroughput } from './recert-snapshot'
import { loadRecertAnalytics } from './recert-admin'
import { buildRecertAnalytics } from './recert-analytics'
import type { ComplianceSnapshotRow } from './recert-trend'

const db = vi.hoisted(() => ({ rows: [] as ComplianceSnapshotRow[], conflicts: [] as string[], filters: [] as [string, unknown][], failed: null as null | object }))
vi.mock('./recert-admin', () => ({ loadRecertAnalytics: vi.fn() }))
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({ rpc: async () => db.failed ?? { data: [], error: null, status: 200 }, from: () => {
    const filters: [string, unknown][] = []
    const query = {
      select: () => query,
      eq: (key: string, value: unknown) => { filters.push([key, value]); db.filters.push([key, value]); return query },
      is: (key: string, value: unknown) => query.eq(key, value),
      gte: () => query, lte: () => query, order: () => query,
      then: (resolve: (v: unknown) => unknown) => Promise.resolve(db.failed ?? {
        data: db.rows.filter((r) => filters.every(([key, value]) => r[key as keyof ComplianceSnapshotRow] === value)), error: null,
      }).then(resolve),
      upsert: async (rows: ComplianceSnapshotRow[], opts: { onConflict: string }) => {
        db.conflicts.push(opts.onConflict)
        const keys = opts.onConflict.split(',') as (keyof ComplianceSnapshotRow)[]
        for (const row of rows) {
          const index = db.rows.findIndex((old) => keys.every((key) => old[key] === row[key]))
          if (index < 0) db.rows.push({ ...row }); else db.rows[index] = { ...row }
        }
        return { error: null }
      },
    }
    return query
  } }),
}))

beforeEach(() => {
  vi.clearAllMocks()
  db.rows = []; db.conflicts = []; db.filters = []; db.failed = null
  vi.mocked(loadRecertAnalytics).mockImplementation(async ({ audience } = {}) => ({
    ...buildRecertAnalytics([], 0),
    kpis: { totalGuards: 10, compliant: audience === 'office' ? 3 : 8, dueSoon: 0, overdue: 2, rate: 80, modulesTracked: 1 },
    byPosition: [],
    byClient: audience === 'office' ? [] : [{ key: 'c1', label: 'Client', totalGuards: 10, compliant: 8, dueSoon: 0, overdue: 2, rate: 80 }],
  }))
})
const now = new Date('2026-09-15T16:30:00Z')

describe('snapshotRecertCompliance', () => {
  it('loads each audience once and stamps both in one PHT-day run without synthetic office clients', async () => {
    expect(await snapshotRecertCompliance(now)).toEqual({ day: '2026-09-16', rows: 3 })
    expect(loadRecertAnalytics).toHaveBeenCalledTimes(2)
    for (const audience of ['guards', 'office']) expect(loadRecertAnalytics).toHaveBeenCalledWith({ now, audience })
    expect(db.conflicts).toEqual(['day,scope,scope_id,audience'])
    expect(db.rows.filter((r) => r.audience === 'office')).toEqual([expect.objectContaining({ scope: 'global', scope_id: null, compliant: 3 })])
  })
  it('overwrites both audiences on a same-day rerun, including null global scope ids', async () => {
    await snapshotRecertCompliance(now)
    db.rows.forEach((r) => { r.compliant = 0 })
    await snapshotRecertCompliance(now)
    expect(db.rows).toHaveLength(3)
    expect(db.rows.filter((r) => r.scope === 'global').map((r) => r.compliant)).toEqual([8, 3])
  })
})

describe('loadComplianceTrend', () => {
  it.each(['guards', 'office', undefined] as const)('filters %s audience independently', async (audience) => {
    await snapshotRecertCompliance(now)
    const points = await loadComplianceTrend({ audience, scope: 'global', fromDay: '2026-09-01', toDay: '2026-09-30' })
    expect(db.filters).toContainEqual(['audience', audience ?? 'guards'])
    expect(points).toHaveLength(1)
    expect(points?.[0].compliant).toBe(audience === 'office' ? 3 : 8)
  })
  it('returns a genuine empty series before the first office snapshot', async () => {
    await snapshotRecertCompliance(now)
    db.rows = db.rows.filter((r) => r.audience === 'guards')
    expect(await loadComplianceTrend({ audience: 'office', scope: 'global', fromDay: '2026-09-01', toDay: '2026-09-30' })).toEqual([])
  })
})

// Catches a failed read drawing as an empty chart ("No snapshots yet", "0 in range").
describe('a read that does not load', () => {
  it.each([
    ['a database error', { data: null, error: { code: '42501' }, status: 401 }],
    ['an unreachable server', { data: null, error: null, status: 0 }],
  ])('answers null, not an empty series, on %s', async (_label, reply) => {
    db.failed = reply
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    expect(await loadComplianceTrend({ scope: 'global', fromDay: '2026-09-01', toDay: '2026-09-30' })).toBeNull()
    expect(await loadRecertThroughput({ fromDay: '2026-09-01', toDay: '2026-09-30' })).toBeNull()
    log.mockRestore()
  })
})
