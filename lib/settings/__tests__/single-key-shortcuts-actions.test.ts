import { beforeEach, describe, expect, it, vi } from 'vitest'

const db = vi.hoisted(() => ({
  user: { id: 'u1' } as { id: string } | null,
  error: null as { message: string } | null,
  upserts: [] as Array<{ row: unknown; opts: unknown }>,
  cookie: false,
}))
vi.mock('next/headers', () => ({ cookies: async () => ({ has: () => db.cookie }) }))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    auth: { getUser: async () => ({ data: { user: db.user } }) },
    from: (table: string) => ({
      upsert: async (row: unknown, opts: unknown) => {
        expect(table).toBe('user_preferences')
        db.upserts.push({ row, opts })
        return { error: db.error }
      },
    }),
  }),
}))

import { saveSingleKeyShortcuts } from '../single-key-shortcuts-actions'

beforeEach(() => { db.user = { id: 'u1' }; db.error = null; db.upserts = []; db.cookie = false })

describe('saveSingleKeyShortcuts', () => {
  it.each([true, false])('upserts only the caller’s own row with %s', async (enabled) => {
    expect(await saveSingleKeyShortcuts('u1', enabled)).toEqual({ ok: true })
    expect(db.upserts).toEqual([{
      row: { user_id: 'u1', single_key_shortcuts: enabled },
      opts: { onConflict: 'user_id' },
    }])
  })

  it('signed out: refuses, writes nothing', async () => {
    db.user = null
    expect(await saveSingleKeyShortcuts('u1', false)).toEqual({ error: 'Not authenticated' })
    expect(db.upserts).toEqual([])
  })

  it('refuses while viewing as someone else, writes nothing', async () => {
    db.cookie = true
    expect(await saveSingleKeyShortcuts('u1', false)).toEqual({ error: 'Not saved while viewing as someone else' })
    expect(db.upserts).toEqual([])
  })

  it('refuses when the owner the provider was mounted for is not the signed-in user', async () => {
    expect(await saveSingleKeyShortcuts('u2', false)).toEqual({ error: 'Signed-in user changed' })
    expect(db.upserts).toEqual([])
  })

  it.each(['false', 0, null, undefined])('a non-boolean (%s) is refused before any read', async (bad) => {
    expect(await saveSingleKeyShortcuts('u1', bad as unknown as boolean)).toEqual({ error: 'Invalid setting' })
    expect(db.upserts).toEqual([])
  })

  it('a database error comes back short, without the raw message', async () => {
    db.error = { message: 'permission denied for table user_preferences' }
    expect(await saveSingleKeyShortcuts('u1', true)).toEqual({ error: 'Could not save the shortcut setting' })
  })
})
