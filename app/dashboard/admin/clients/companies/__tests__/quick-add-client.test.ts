import { describe, it, expect, vi, beforeEach } from 'vitest'

// quickAddClient backs the Company pickers' "Add “…” as a new client" row. Pins:
// both authz axes run, a near-duplicate name returns the existing client instead
// of inserting, and DB failures never reach the user as raw text.

const mocks = vi.hoisted(() => ({
  requireAdmin: vi.fn(async () => ({})),
  requireSectionEdit: vi.fn(async () => ({ ok: true }) as { ok: true } | { ok: false; error: string }),
  revalidatePath: vi.fn(),
  existing: [] as { id: string; name: string }[],
  readError: null as { message: string } | null,
  insertResult: { data: { id: 'new-1', name: 'Acme Security' }, error: null } as { data: unknown; error: { message: string } | null },
  inserted: [] as unknown[],
}))

vi.mock('next/cache', () => ({ revalidatePath: mocks.revalidatePath }))
vi.mock('@/lib/auth', () => ({ requireAdmin: mocks.requireAdmin }))
vi.mock('@/lib/admin-rbac/require', () => ({ requireSectionEdit: mocks.requireSectionEdit, requireSectionView: vi.fn() }))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    from: (table: string) => {
      if (table !== 'clients') throw new Error(`unexpected table ${table}`)
      return {
        select: async () => ({ data: mocks.readError ? null : mocks.existing, error: mocks.readError }),
        insert: (row: unknown) => {
          mocks.inserted.push(row)
          return { select: () => ({ single: async () => mocks.insertResult }) }
        },
      }
    },
  }),
}))

import { quickAddClient } from '../actions'

beforeEach(() => {
  vi.clearAllMocks()
  mocks.requireSectionEdit.mockResolvedValue({ ok: true })
  mocks.existing = [{ id: 'globe', name: 'Globe Telecom, Inc.' }]
  mocks.readError = null
  mocks.insertResult = { data: { id: 'new-1', name: 'Acme Security' }, error: null }
  mocks.inserted = []
})

describe('quickAddClient', () => {
  it('runs the admin tier gate AND the clients edit gate; a denial inserts nothing', async () => {
    mocks.requireSectionEdit.mockResolvedValueOnce({ ok: false, error: 'You can view clients but not edit them.' })
    const r = await quickAddClient('Acme Security')
    expect(mocks.requireAdmin).toHaveBeenCalled()
    expect(mocks.requireSectionEdit).toHaveBeenCalledWith('clients')
    expect(r).toEqual({ error: 'You can view clients but not edit them.' })
    expect(mocks.inserted).toEqual([])
  })

  it('a blank name is refused', async () => {
    expect(await quickAddClient('   ')).toEqual({ error: 'Client name is required' })
    expect(mocks.inserted).toEqual([])
  })

  it('a name that normalizes equal to an existing client returns that client, flagged existed', async () => {
    const r = await quickAddClient('  globe telecom ')
    expect(r).toEqual({ ok: true, id: 'globe', name: 'Globe Telecom, Inc.', existed: true })
    expect(mocks.inserted).toEqual([])
    expect(mocks.revalidatePath).not.toHaveBeenCalled()
  })

  it('a new name is inserted (whitespace collapsed), without a route revalidate', async () => {
    const r = await quickAddClient('  Acme   Security ')
    expect(mocks.inserted).toEqual([{ name: 'Acme Security' }])
    expect(r).toEqual({ ok: true, id: 'new-1', name: 'Acme Security', existed: false })
    expect(mocks.revalidatePath).not.toHaveBeenCalled()
  })

  it('an insert failure returns a friendly message, never the DB text', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    mocks.insertResult = { data: null, error: { message: 'duplicate key value violates unique constraint "clients_name_key"' } }
    const r = await quickAddClient('Acme Security')
    expect(r).toEqual({ error: 'Couldn’t add the client — try again.' })
    spy.mockRestore()
  })

  it('a failed read of the existing clients does not insert blind', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    mocks.readError = { message: 'boom' }
    const r = await quickAddClient('Acme Security')
    expect(r).toEqual({ error: 'Couldn’t add the client — try again.' })
    expect(mocks.inserted).toEqual([])
    spy.mockRestore()
  })
})
