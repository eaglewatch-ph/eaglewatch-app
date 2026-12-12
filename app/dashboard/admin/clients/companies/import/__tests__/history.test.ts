import { describe, it, expect, vi, beforeEach } from 'vitest'

// Import history (owner extra, Task 17). Pins: reads only the client.ids.import action, newest first, limit 20; counts are
// array lengths from metadata (garbled/missing -> 0, never throws); actor name falls back profile -> email -> 'System';
// a read error is logged with a constant message and the page still gets [].

type Err = { code?: string; message: string } | null

const mocks = vi.hoisted(() => ({
  hasAdminClient: vi.fn(() => true),
  auditRows: [] as unknown[],
  auditError: null as Err,
  profiles: [] as unknown[],
  profilesError: null as Err,
  calls: [] as Array<[string, ...unknown[]]>,
}))

vi.mock('server-only', () => ({}))
vi.mock('@/lib/audit-log', () => ({ AUDIT_ACTIONS: { client: { ids_import: 'client.ids.import' } } }))
vi.mock('@/lib/supabase/admin', () => ({
  hasAdminClient: mocks.hasAdminClient,
  createAdminClient: () => ({
    from: (table: string) => {
      mocks.calls.push(['from', table])
      const result = () =>
        table === 'audit_log'
          ? { data: mocks.auditError ? null : mocks.auditRows, error: mocks.auditError }
          : { data: mocks.profilesError ? null : mocks.profiles, error: mocks.profilesError }
      const chain: Record<string, unknown> = {}
      for (const m of ['select', 'eq', 'order', 'limit', 'in']) {
        chain[m] = (...a: unknown[]) => { mocks.calls.push([m, ...a]); return chain }
      }
      chain.then = (res: (v: unknown) => unknown) => Promise.resolve(result()).then(res)
      return chain
    },
  }),
}))

import { loadClientIdImportHistory } from '../history'

const row = (over: Record<string, unknown>) => ({
  actor_id: 'a1', actor_email: 'a1@example.test', created_at: '2026-10-20T01:00:00Z',
  metadata: { importId: 'imp-1', createdGroups: [{ id: 'g1' }], companies: [{ id: 'c1' }, { id: 'c2' }, { id: 'c3' }] },
  ...over,
})

beforeEach(() => {
  mocks.hasAdminClient.mockReturnValue(true)
  mocks.auditRows = []
  mocks.auditError = null
  mocks.profiles = []
  mocks.profilesError = null
  mocks.calls.length = 0
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

describe('loadClientIdImportHistory', () => {
  it('queries only the import action, newest first, limit 20', async () => {
    await loadClientIdImportHistory()
    expect(mocks.calls).toContainEqual(['from', 'audit_log'])
    expect(mocks.calls).toContainEqual(['select', 'actor_id, actor_email, created_at, metadata'])
    expect(mocks.calls).toContainEqual(['eq', 'action', 'client.ids.import'])
    expect(mocks.calls).toContainEqual(['order', 'created_at', { ascending: false }])
    expect(mocks.calls).toContainEqual(['limit', 20])
  })

  it('maps counts from the metadata array lengths and resolves the profile name', async () => {
    mocks.auditRows = [row({})]
    mocks.profiles = [{ id: 'a1', full_name: 'Ana Admin' }]
    expect(await loadClientIdImportHistory()).toEqual([
      { at: '2026-10-20T01:00:00Z', actorName: 'Ana Admin', companiesChanged: 3, groupsCreated: 1, importId: 'imp-1' },
    ])
  })

  it('falls back to the actor email, then System', async () => {
    mocks.auditRows = [
      row({ actor_id: 'a1', actor_email: 'a1@example.test' }),
      row({ actor_id: null, actor_email: 'x@example.test' }),
      row({ actor_id: null, actor_email: null }),
    ]
    mocks.profiles = [{ id: 'a1', full_name: '' }]
    const out = await loadClientIdImportHistory()
    expect(out?.map((r) => r.actorName)).toEqual(['a1@example.test', 'x@example.test', 'System'])
  })

  it('tolerates null, non-object and garbled metadata (counts 0, importId null)', async () => {
    mocks.auditRows = [
      row({ metadata: null }),
      row({ metadata: 'oops' }),
      row({ metadata: { importId: 5, createdGroups: 'x', companies: { length: 9 } } }),
    ]
    const out = await loadClientIdImportHistory()
    expect(out).toHaveLength(3)
    for (const r of out ?? []) expect(r).toMatchObject({ companiesChanged: 0, groupsCreated: 0, importId: null })
  })

  it('returns null (unavailable, not empty) and logs a constant message when the audit read fails', async () => {
    mocks.auditError = { code: '42501', message: 'secret detail' }
    expect(await loadClientIdImportHistory()).toBeNull()
    expect(console.error).toHaveBeenCalledWith('[client-ids import] history read failed', { error: mocks.auditError })
  })

  it('still lists rows (email fallback) when the profile lookup fails', async () => {
    mocks.auditRows = [row({})]
    mocks.profilesError = { message: 'boom' }
    const out = await loadClientIdImportHistory()
    expect(out?.[0].actorName).toBe('a1@example.test')
  })

  it('returns null without querying, and logs, when the service role is not configured', async () => {
    mocks.hasAdminClient.mockReturnValue(false)
    expect(await loadClientIdImportHistory()).toBeNull()
    expect(mocks.calls).toEqual([])
    expect(console.error).toHaveBeenCalledWith('[client-ids import] history unavailable: no service role')
  })
})
