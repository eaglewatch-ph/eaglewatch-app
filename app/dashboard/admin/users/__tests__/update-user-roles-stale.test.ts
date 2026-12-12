import { beforeEach, describe, expect, it, vi } from 'vitest'

// updateUserRoles writes the whole operational role list the client computed from its props. It must refuse (write nothing, audit nothing) when
// the screen was stale: the stored list differs from the list the screen showed, or changes between the read and the write (compare-and-set).

const mocks = vi.hoisted(() => ({
  stored: ['guard', 'super_admin'] as string[],
  readError: null as { message: string } | null,
  updateRows: [{ id: 'u2' }] as Array<{ id: string }>,
  updateError: null as { message: string } | null,
  updates: [] as Array<{ patch: unknown; filters: Array<[string, ...unknown[]]> }>,
  audit: vi.fn(async (_e: unknown) => undefined),
}))

vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/lib/audit-log', () => ({
  logAuditEvent: mocks.audit,
  AUDIT_ACTIONS: { user: { role: { grant: 'grant', revoke: 'revoke' } } },
}))
vi.mock('@/lib/auth', () => ({
  requireAdmin: vi.fn(async () => undefined),
  requireUserEditPermission: vi.fn(async () => undefined),
}))
vi.mock('@/lib/employees/pii-lookup', () => ({ loadOneEmployeePii: vi.fn(async () => ({})) }))
vi.mock('@/lib/employees/link-defaults', () => ({ resolveLinkDefaults: () => ({}), fetchSupervisorTitles: async () => [] }))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    from: () => {
      let update: { patch: unknown; filters: Array<[string, ...unknown[]]> } | null = null
      const q: Record<string, unknown> = {}
      q.select = (...a: unknown[]) => { update?.filters.push(['select', ...a]); return q }
      q.eq = (...a: unknown[]) => { update?.filters.push(['eq', ...a]); return q }
      q.contains = (...a: unknown[]) => { update?.filters.push(['contains', ...a]); return q }
      q.containedBy = (...a: unknown[]) => { update?.filters.push(['containedBy', ...a]); return q }
      q.update = (patch: unknown) => { update = { patch, filters: [] }; mocks.updates.push(update); return q }
      q.maybeSingle = async () => ({ data: mocks.readError ? null : { roles: mocks.stored }, error: mocks.readError })
      // the conditional update is awaited directly
      q.then = (res: (v: unknown) => unknown) => res({ data: mocks.updateError ? null : mocks.updateRows, error: mocks.updateError })
      return q
    },
  }),
}))
vi.mock('@/lib/supabase/admin', () => ({ hasAdminClient: () => true, createAdminClient: () => ({}) }))

import { updateUserRoles, bulkAssignRole } from '../actions'

const STALE = "This account's roles were changed somewhere else. Reload the list, check it and try again."

beforeEach(() => {
  mocks.stored = ['guard', 'super_admin']
  mocks.readError = null
  mocks.updateRows = [{ id: 'u2' }]
  mocks.updateError = null
  mocks.updates = []
  mocks.audit.mockClear()
})

describe('updateUserRoles — stale screen guard', () => {
  // Failure caught: a screen that matches the database (same set, other order) must still save, with the write pinned to the array just read.
  it('allows a save when the stored operational roles equal what the screen showed (order-insensitive)', async () => {
    mocks.stored = ['guard', 'sa', 'super_admin']
    const res = await updateUserRoles('u2', ['guard', 'sa', 'supervisor'], ['sa', 'guard'])
    expect(res).toEqual({})
    expect(mocks.updates).toHaveLength(1)
    expect(mocks.updates[0].patch).toEqual({ roles: expect.arrayContaining(['guard', 'sa', 'supervisor', 'super_admin']) })
    expect(mocks.updates[0].filters).toEqual(expect.arrayContaining([
      ['eq', 'id', 'u2'], ['contains', 'roles', ['guard', 'sa', 'super_admin']], ['containedBy', 'roles', ['guard', 'sa', 'super_admin']],
    ]))
    expect(mocks.audit).toHaveBeenCalledTimes(1)
  })

  // Failure caught: a second tab / another admin's edit is silently overwritten (re-grants or drops roles) because the client list is written blindly.
  it('refuses when another admin changed the roles since the screen loaded: no write, no audit', async () => {
    mocks.stored = ['guard', 'sa']
    const res = await updateUserRoles('u2', ['guard', 'supervisor'], ['guard'])
    expect(res).toEqual({ error: STALE })
    expect(mocks.updates).toHaveLength(0)
    expect(mocks.audit).not.toHaveBeenCalled()
  })

  // Failure caught: a change landing between the read and the write is overwritten (read matched, the row moved on).
  it('refuses when the conditional update matches no row (race): no audit', async () => {
    mocks.updateRows = []
    const res = await updateUserRoles('u2', ['guard', 'sa'], ['guard'])
    expect(res).toEqual({ error: STALE })
    expect(mocks.updates).toHaveLength(1)
    expect(mocks.audit).not.toHaveBeenCalled()
  })

  // Failure caught: a failed read looked like "no roles stored", so the check passed or the write went ahead blind.
  it('fails closed when the stored roles cannot be read: error, no write', async () => {
    mocks.readError = { message: 'db down' }
    const res = await updateUserRoles('u2', ['guard', 'sa'], ['guard'])
    expect(res).toEqual({ error: "Couldn't check this account's current roles. Try again." })
    expect(mocks.updates).toHaveLength(0)
    expect(mocks.audit).not.toHaveBeenCalled()
  })

  // Failure caught: the empty-list check moves back above the stale check, so a stale screen gets a generic thrown failure instead of the stale reason.
  it('a stale screen that also sends an empty list gets the stale reason, not a throw', async () => {
    mocks.stored = ['guard', 'sa']
    const res = await updateUserRoles('u2', [], ['guard'])
    expect(res).toEqual({ error: STALE })
    expect(mocks.updates).toHaveLength(0)
  })

  // Failure caught: the empty-list check throws, so the admin sees the generic "may have saved" text instead of a plain refusal; or it is dropped / lands after the update and a matching screen writes an account with no operational role.
  it('a matching screen sending an empty list resolves to a plain refusal before any write or audit', async () => {
    mocks.stored = ['guard']
    await expect(updateUserRoles('u2', [], ['guard'])).resolves.toEqual({ error: 'An account needs at least one role.' })
    expect(mocks.updates).toHaveLength(0)
    expect(mocks.audit).not.toHaveBeenCalled()
  })

  // Failure caught: bulk "Assign role" counts a stale-refused target as assigned.
  it('bulkAssignRole counts a target refused as stale as failed, not ok', async () => {
    mocks.stored = ['guard']
    mocks.updateRows = [] // the target changes between the bulk read and the write
    const res = await bulkAssignRole(['u2'], 'sa')
    expect(res).toEqual({ ok: 0, skipped: 0, failed: 1, errors: [STALE] })
  })
})
