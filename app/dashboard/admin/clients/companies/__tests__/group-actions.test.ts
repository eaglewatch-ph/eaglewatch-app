import { describe, it, expect, vi, beforeEach } from 'vitest'

// Client Groups CRUD (spec §3.2). Pins: the rate limit wraps every export and short-circuits untouched, both authz axes
// run (denials throw / return the gate text with no DB call), create is a case-insensitive get-or-create that survives
// the unique-name race, and DB failures never reach the user as raw text.

type Err = { code?: string; message: string } | null

const mocks = vi.hoisted(() => ({
  limited: null as null | { error: 'rate_limit_exceeded'; message: string; retryAfter: number },
  requireAdmin: vi.fn(async () => ({})),
  requireAdminSectionEdit: vi.fn(async () => ({ ok: true }) as { ok: true } | { ok: false; error: string }),
  revalidatePath: vi.fn(),
  logAuditEvent: vi.fn(async () => {}),
  from: vi.fn(),
  lookups: [] as { data: { id: string; name: string }[] | null; error: Err }[],
  ilikePatterns: [] as string[],
  inserted: [] as unknown[],
  insertResult: { data: { id: 'g-new', name: 'Ayala Properties' }, error: null } as { data: unknown; error: Err },
  updateResult: { data: { id: 'g1' }, error: null } as { data: unknown; error: Err },
  updated: [] as unknown[],
  memberCount: { count: 3, error: null } as { count: number | null; error: Err },
  countCalls: [] as unknown[],
  deleteResult: { data: [{ id: 'g1' }], error: null } as { data: { id: string }[] | null; error: Err },
  deletedIds: [] as string[],
}))

vi.mock('next/cache', () => ({ revalidatePath: mocks.revalidatePath }))
vi.mock('@/lib/auth', () => ({ requireAdmin: mocks.requireAdmin }))
vi.mock('@/lib/admin-rbac/require', () => ({ requireAdminSectionEdit: mocks.requireAdminSectionEdit }))
vi.mock('@/lib/rate-limit/wrap', () => ({
  withRateLimit:
    (_name: unknown, handler: (u: { id: string }, ...a: unknown[]) => Promise<unknown>) =>
    (...args: unknown[]) =>
      mocks.limited ?? handler({ id: 'u1' }, ...args),
}))
vi.mock('@/lib/audit-log', () => ({
  logAuditEvent: mocks.logAuditEvent,
  AUDIT_ACTIONS: {
    client_group: { create: 'client_group.create', rename: 'client_group.rename', delete: 'client_group.delete' },
  },
}))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    from: (table: string) => {
      mocks.from(table)
      if (table === 'client_groups') {
        return {
          select: () => ({
            ilike: (_col: string, pattern: string) => {
              mocks.ilikePatterns.push(pattern)
              return { limit: async () => mocks.lookups.shift() ?? { data: [], error: null } }
            },
          }),
          insert: (row: unknown) => {
            mocks.inserted.push(row)
            return { select: () => ({ single: async () => mocks.insertResult }) }
          },
          update: (row: unknown) => {
            mocks.updated.push(row)
            return { eq: () => ({ select: () => ({ maybeSingle: async () => mocks.updateResult }) }) }
          },
          delete: () => ({
            eq: (_col: string, id: string) => {
              mocks.deletedIds.push(id)
              return { select: async () => mocks.deleteResult }
            },
          }),
        }
      }
      if (table === 'clients') {
        return {
          select: (cols: string, opts: unknown) => ({
            eq: async (col: string, id: string) => {
              mocks.countCalls.push({ cols, opts, col, id })
              return mocks.memberCount
            },
          }),
        }
      }
      throw new Error(`unexpected table ${table}`)
    },
  }),
}))

import { createClientGroup, renameClientGroup, deleteClientGroup } from '../group-actions'

const COMPANIES = '/dashboard/admin/clients/companies'
const GROUPS = '/dashboard/admin/clients/companies/groups'
const DETACHMENTS = '/dashboard/admin/clients/detachments'

beforeEach(() => {
  vi.clearAllMocks()
  vi.spyOn(console, 'error').mockImplementation(() => {})
  mocks.limited = null
  mocks.requireAdmin.mockResolvedValue({})
  mocks.requireAdminSectionEdit.mockResolvedValue({ ok: true })
  mocks.lookups = []
  mocks.ilikePatterns = []
  mocks.inserted = []
  mocks.insertResult = { data: { id: 'g-new', name: 'Ayala Properties' }, error: null }
  mocks.updateResult = { data: { id: 'g1' }, error: null }
  mocks.updated = []
  mocks.memberCount = { count: 3, error: null }
  mocks.countCalls = []
  mocks.deleteResult = { data: [{ id: 'g1' }], error: null }
  mocks.deletedIds = []
})

describe('authorization', () => {
  it('not signed in: requireAdmin rejects, so the action rejects (denials throw)', async () => {
    mocks.requireAdmin.mockRejectedValueOnce(new Error('NEXT_REDIRECT'))
    await expect(createClientGroup('Ayala')).rejects.toThrow('NEXT_REDIRECT')
    expect(mocks.from).not.toHaveBeenCalled()
  })

  it('read-only Clients access returns the gate text and makes no from() call', async () => {
    mocks.requireAdminSectionEdit.mockResolvedValue({ ok: false, error: 'Read-only access' })
    expect(await createClientGroup('Ayala')).toEqual({ error: 'Read-only access' })
    expect(await renameClientGroup('g1', 'Ayala')).toEqual({ error: 'Read-only access' })
    expect(await deleteClientGroup('g1')).toEqual({ error: 'Read-only access' })
    expect(mocks.from).not.toHaveBeenCalled()
    expect(mocks.requireAdminSectionEdit).toHaveBeenCalledWith('clients', 'manage client groups')
  })

  it('a non-admin classification gets the admins-only text', async () => {
    mocks.requireAdminSectionEdit.mockResolvedValue({ ok: false, error: 'Only admins can manage client groups' })
    expect(await deleteClientGroup('g1')).toEqual({ error: 'Only admins can manage client groups' })
    expect(mocks.from).not.toHaveBeenCalled()
  })
})

describe('createClientGroup', () => {
  it('inserts the whitespace-collapsed name only (no created_by) when none exists', async () => {
    const r = await createClientGroup('  Ayala   Properties ')
    expect(mocks.inserted).toEqual([{ name: 'Ayala Properties' }])
    expect(Object.keys(mocks.inserted[0] as object)).not.toContain('created_by')
    expect(r).toEqual({ ok: true, id: 'g-new', name: 'Ayala Properties', existed: false })
    expect(mocks.logAuditEvent).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'client_group.create', resourceType: 'client_group', resourceId: 'g-new' }),
    )
  })

  it('returns an existing case-insensitive match instead of inserting', async () => {
    mocks.lookups = [{ data: [{ id: 'g9', name: 'ayala properties' }], error: null }]
    const r = await createClientGroup('Ayala Properties')
    expect(r).toEqual({ ok: true, id: 'g9', name: 'ayala properties', existed: true })
    expect(mocks.inserted).toEqual([])
    expect(mocks.logAuditEvent).not.toHaveBeenCalled()
  })

  it('escapes LIKE wildcards so the lookup is an exact match', async () => {
    await createClientGroup('100%_Grp\\x')
    expect(mocks.ilikePatterns).toEqual(['100\\%\\_Grp\\\\x'])
  })

  it('maps * to a single-char wildcard (PostgREST would rewrite it to %)', async () => {
    await createClientGroup('Ayala*')
    expect(mocks.ilikePatterns).toEqual(['Ayala_'])
  })

  it('a * name whose wildcard lookup returns only a non-matching row still inserts', async () => {
    mocks.lookups = [{ data: [{ id: 'g9', name: 'Ayala Properties' }], error: null }]
    mocks.insertResult = { data: { id: 'g-star', name: 'Ayala*' }, error: null }
    const r = await createClientGroup('Ayala*')
    expect(mocks.inserted).toEqual([{ name: 'Ayala*' }])
    expect(r).toEqual({ ok: true, id: 'g-star', name: 'Ayala*', existed: false })
  })

  it('finds the true exact match even when a wildcard match comes first', async () => {
    mocks.lookups = [{ data: [{ id: 'g9', name: 'Ayala Properties' }, { id: 'g10', name: 'AYALA_' }], error: null }]
    const r = await createClientGroup('ayala_')
    expect(r).toEqual({ ok: true, id: 'g10', name: 'AYALA_', existed: true })
    expect(mocks.inserted).toEqual([])
  })

  it('the 23505 re-select also ignores wildcard-only matches', async () => {
    mocks.lookups = [
      { data: [], error: null },
      { data: [{ id: 'g9', name: 'Ayala Properties' }], error: null },
    ]
    mocks.insertResult = { data: null, error: { code: '23505', message: 'dup' } }
    expect(await createClientGroup('Ayala*')).toEqual({ error: 'Couldn’t add the group — try again.' })
  })

  it('a 23505 insert race re-selects the winner and returns it as existed', async () => {
    mocks.lookups = [
      { data: [], error: null },
      { data: [{ id: 'winner', name: 'Ayala Properties' }], error: null },
    ]
    mocks.insertResult = { data: null, error: { code: '23505', message: 'duplicate key value violates "client_groups_name_lower_key"' } }
    const r = await createClientGroup('Ayala Properties')
    expect(r).toEqual({ ok: true, id: 'winner', name: 'Ayala Properties', existed: true })
    expect(mocks.logAuditEvent).not.toHaveBeenCalled()
  })

  it('an empty name is refused', async () => {
    expect(await createClientGroup('   ')).toEqual({ error: 'Group name is required' })
    expect(mocks.from).not.toHaveBeenCalled()
  })

  it('121 characters is refused; 120 is accepted', async () => {
    expect(await createClientGroup('a'.repeat(121))).toEqual({ error: 'Group name must be 120 characters or fewer' })
    expect(mocks.from).not.toHaveBeenCalled()
    mocks.insertResult = { data: { id: 'g-long', name: 'a'.repeat(120) }, error: null }
    expect(await createClientGroup('a'.repeat(120))).toMatchObject({ ok: true, existed: false })
  })

  it('a failed lookup does not insert blind, and never leaks the DB text', async () => {
    mocks.lookups = [{ data: null, error: { message: 'boom: secret detail' } }]
    const r = await createClientGroup('Ayala')
    expect(r).toEqual({ error: 'Couldn’t add the group — try again.' })
    expect(mocks.inserted).toEqual([])
  })

  it('an insert failure returns the fixed text', async () => {
    mocks.insertResult = { data: null, error: { code: '42501', message: 'permission denied for table client_groups' } }
    expect(await createClientGroup('Ayala')).toEqual({ error: 'Couldn’t add the group — try again.' })
    expect(mocks.logAuditEvent).not.toHaveBeenCalled()
  })

  it('does not revalidate (called from inside the company form)', async () => {
    await createClientGroup('Ayala')
    expect(mocks.revalidatePath).not.toHaveBeenCalled()
  })
})

describe('renameClientGroup', () => {
  it('renames, audits ids only, and revalidates both paths', async () => {
    const r = await renameClientGroup('g1', '  Ayala   Land ')
    expect(mocks.updated).toEqual([{ name: 'Ayala Land' }])
    expect(r).toEqual({ ok: true, name: 'Ayala Land' })
    expect(mocks.logAuditEvent).toHaveBeenCalledWith({
      action: 'client_group.rename',
      resourceType: 'client_group',
      resourceId: 'g1',
      metadata: { group_id: 'g1' },
    })
    expect(mocks.revalidatePath.mock.calls).toEqual([[COMPANIES], [GROUPS], [DETACHMENTS, 'layout']])
  })

  it('a 23505 is the duplicate-name sentence', async () => {
    mocks.updateResult = { data: null, error: { code: '23505', message: 'duplicate key' } }
    expect(await renameClientGroup('g1', 'Taken')).toEqual({ error: 'Another group already has that name.' })
    expect(mocks.logAuditEvent).not.toHaveBeenCalled()
  })

  it('other DB errors return fixed text', async () => {
    mocks.updateResult = { data: null, error: { message: 'raw db text' } }
    expect(await renameClientGroup('g1', 'X')).toEqual({ error: 'Could not rename this group. Reload and try again.' })
  })

  it('a group that no longer exists is reported', async () => {
    mocks.updateResult = { data: null, error: null }
    expect(await renameClientGroup('gone', 'X')).toEqual({ error: 'That group no longer exists. Reload.' })
    expect(mocks.logAuditEvent).not.toHaveBeenCalled()
  })

  it('validates the name before touching the DB', async () => {
    expect(await renameClientGroup('g1', ' ')).toEqual({ error: 'Group name is required' })
    expect(await renameClientGroup('g1', 'a'.repeat(121))).toEqual({ error: 'Group name must be 120 characters or fewer' })
    expect(mocks.from).not.toHaveBeenCalled()
  })
})

describe('deleteClientGroup', () => {
  it('counts members, deletes, audits { members }, and revalidates both paths', async () => {
    const r = await deleteClientGroup('g1')
    expect(mocks.countCalls).toEqual([{ cols: 'id', opts: { count: 'exact', head: true }, col: 'client_group_id', id: 'g1' }])
    expect(mocks.deletedIds).toEqual(['g1'])
    expect(r).toEqual({ ok: true, members: 3 })
    expect(mocks.logAuditEvent).toHaveBeenCalledWith({
      action: 'client_group.delete',
      resourceType: 'client_group',
      resourceId: 'g1',
      metadata: { members: 3 },
    })
    expect(mocks.revalidatePath.mock.calls).toEqual([[COMPANIES], [GROUPS], [DETACHMENTS, 'layout']])
  })

  it('a group that was already gone (nothing deleted) is reported, with no audit or ok', async () => {
    mocks.deleteResult = { data: [], error: null }
    expect(await deleteClientGroup('g1')).toEqual({ error: 'That group no longer exists. Reload.' })
    expect(mocks.logAuditEvent).not.toHaveBeenCalled()
    expect(mocks.revalidatePath).not.toHaveBeenCalled()
  })

  it('a delete error returns fixed text and audits nothing', async () => {
    mocks.deleteResult = { data: null, error: { message: 'raw db text' } }
    expect(await deleteClientGroup('g1')).toEqual({ error: 'Could not delete this group. Reload and try again.' })
    expect(mocks.logAuditEvent).not.toHaveBeenCalled()
    expect(mocks.revalidatePath).not.toHaveBeenCalled()
  })

  it('a count-read error returns the same text and never deletes', async () => {
    mocks.memberCount = { count: null, error: { message: 'raw db text' } }
    expect(await deleteClientGroup('g1')).toEqual({ error: 'Could not delete this group. Reload and try again.' })
    expect(mocks.deletedIds).toEqual([])
    expect(mocks.logAuditEvent).not.toHaveBeenCalled()
  })
})

describe('rate limit', () => {
  it('each action returns the limiter result untouched and calls nothing else', async () => {
    const limited = { error: 'rate_limit_exceeded' as const, message: 'Slow down', retryAfter: 5 }
    mocks.limited = limited
    expect(await createClientGroup('A')).toBe(limited)
    expect(await renameClientGroup('g1', 'A')).toBe(limited)
    expect(await deleteClientGroup('g1')).toBe(limited)
    expect(mocks.requireAdmin).not.toHaveBeenCalled()
    expect(mocks.from).not.toHaveBeenCalled()
    expect(mocks.logAuditEvent).not.toHaveBeenCalled()
  })
})
