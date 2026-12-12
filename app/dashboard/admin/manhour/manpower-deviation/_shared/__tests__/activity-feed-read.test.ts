// Since migration 20261224100400_audit_impersonation_deny_all the session client cannot read audit_log, so the
// Manpower Deviation "recent activity" feed (?type=all) came back empty for everyone. The rows are read through
// the admin client; the page keeps its fail-closed per-detachment filter for non-admin-tier viewers.

import { describe, it, expect, vi, beforeEach } from 'vitest'

let adminAvailable = true
let adminResult: { data: unknown; error: { message: string } | null } = { data: [], error: null }
const limits: unknown[] = []
const inCalls: Array<[string, unknown[]]> = []
let auditQueries = 0
const sessionClientCreated = vi.fn()

vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn(async () => { sessionClientCreated(); return {} }),
}))
vi.mock('@/lib/supabase/admin', () => ({
  hasAdminClient: () => adminAvailable,
  createAdminClient: () => ({
    from: (table: string) => {
      if (table !== 'audit_log') throw new Error(`unexpected table ${table}`)
      auditQueries++
      const chain: Record<string, unknown> = {}
      for (const m of ['select', 'order']) chain[m] = () => chain
      chain.in = (col: string, vals: unknown[]) => { inCalls.push([col, vals]); return chain }
      chain.limit = (n: number) => { limits.push(n); return chain }
      chain.then = (res: (v: unknown) => unknown) => res(adminResult)
      return chain
    },
  }),
}))

import { readDeviationActivityRows } from '../activity-feed-read'

const ACTIONS = ['deviation.extension.review']
const ROWS = [
  { id: 'a1', actor_id: null, action: 'deviation.extension.review', resource_type: 'duty_extensions', resource_id: 'x1', created_at: '2026-10-05T10:00:00Z' },
  { id: 'a2', actor_id: null, action: 'deviation.extension.review', resource_type: 'duty_extensions', resource_id: 'x2', created_at: '2026-10-05T09:00:00Z' },
]

beforeEach(() => {
  adminAvailable = true
  adminResult = { data: ROWS, error: null }
  limits.length = 0
  inCalls.length = 0
  auditQueries = 0
  sessionClientCreated.mockClear()
})

describe('readDeviationActivityRows', () => {
  it('returns the audit rows read through the admin client (10 for admin tier, 30 otherwise)', async () => {
    expect(await readDeviationActivityRows({ isAdminTier: true, actions: ACTIONS })).toEqual(ROWS)
    expect(await readDeviationActivityRows({ isAdminTier: false, actions: ACTIONS, resourceIds: ['x1', 'x2'] })).toEqual(ROWS)
    expect(limits).toEqual([10, 30])
    expect(sessionClientCreated).not.toHaveBeenCalled()
  })

  // An SA's own-detachment rows were dropped when 30+ newer audit rows from another detachment existed: the read took
  // the latest 30 agency-wide and the page filtered afterwards (#2504). Non-admin reads are now limited to the
  // viewer's own resource ids at the database.
  it('restricts a non-admin read to the given resource ids, and leaves admin tier unfiltered', async () => {
    await readDeviationActivityRows({ isAdminTier: false, actions: ACTIONS, resourceIds: ['x1', 'x2'] })
    expect(inCalls).toContainEqual(['resource_id', ['x1', 'x2']])
    inCalls.length = 0
    await readDeviationActivityRows({ isAdminTier: true, actions: ACTIONS })
    expect(inCalls.map(([c]) => c)).toEqual(['action'])
  })

  it('does not read audit_log for a non-admin viewer with no candidate resource ids', async () => {
    expect(await readDeviationActivityRows({ isAdminTier: false, actions: ACTIONS, resourceIds: [] })).toEqual([])
    expect(await readDeviationActivityRows({ isAdminTier: false, actions: ACTIONS })).toEqual([])
    expect(auditQueries).toBe(0)
  })

  it('returns an empty feed without a service-role key', async () => {
    adminAvailable = false
    expect(await readDeviationActivityRows({ isAdminTier: true, actions: ACTIONS })).toEqual([])
  })

  it('returns an empty feed (constant-message warning) when the read errors', async () => {
    adminResult = { data: null, error: { message: 'boom' } }
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    expect(await readDeviationActivityRows({ isAdminTier: true, actions: ACTIONS })).toEqual([])
    expect(warn).toHaveBeenCalledWith('[manpower-deviation] activity feed unavailable')
    warn.mockRestore()
  })
})
