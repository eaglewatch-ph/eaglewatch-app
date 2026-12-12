import { beforeEach, describe, expect, it, vi } from 'vitest'

const db = vi.hoisted(() => ({
  user: { id: 'u1' } as { id: string } | null,
  error: null as { message: string } | null,
  upserts: [] as Array<{ row: unknown; opts: unknown }>,
}))
const cookieState = vi.hoisted(() => ({ present: false }))
vi.mock('next/headers', () => ({
  cookies: async () => ({ has: (n: string) => cookieState.present && n === 'eaglewatch_imp_backup' }),
}))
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

import { resetNavOpenGroups, saveNavOpenGroups } from '../nav-open-groups-actions'

beforeEach(() => { db.user = { id: 'u1' }; db.error = null; db.upserts = []; cookieState.present = false })

describe('saveNavOpenGroups', () => {
  it('upserts only the caller’s own row, with known labels in nav order', async () => {
    expect(await saveNavOpenGroups('u1', ['Security Assistant', 'Made Up', 'Clients'])).toEqual({ ok: true })
    expect(db.upserts).toEqual([{
      row: { user_id: 'u1', nav_open_groups: ['Clients', 'Security Assistant'] },
      opts: { onConflict: 'user_id' },
    }])
  })

  it('touches only nav_open_groups — the display prefs on the same row are left alone', async () => {
    await saveNavOpenGroups('u1', [])
    expect(Object.keys(db.upserts[0].row as object).sort()).toEqual(['nav_open_groups', 'user_id'])
  })

  it('signed out: refuses, writes nothing', async () => {
    db.user = null
    expect(await saveNavOpenGroups('u1', ['Clients'])).toEqual({ error: 'Not authenticated' })
    expect(db.upserts).toEqual([])
  })

  it('a non-array payload is refused before any read', async () => {
    expect(await saveNavOpenGroups('u1', 'Clients' as unknown as string[])).toEqual({ error: 'Invalid groups' })
    expect(db.upserts).toEqual([])
  })

  it('a database error comes back short, without the raw message', async () => {
    db.error = { message: 'new row violates check constraint "user_preferences_nav_open_groups_len"' }
    expect(await saveNavOpenGroups('u1', ['Clients'])).toEqual({ error: 'Could not save the sidebar groups' })
  })

  it('refuses a mismatched owner and writes nothing', async () => {
    expect(await saveNavOpenGroups('someone-else', ['Clients'])).toEqual({ error: 'Signed-in user changed' })
    expect(db.upserts).toEqual([])
  })

  it('refuses while viewing as someone else and writes nothing', async () => {
    cookieState.present = true
    expect(await saveNavOpenGroups('u1', ['Clients'])).toEqual({ error: 'Not saved while viewing as someone else' })
    expect(db.upserts).toEqual([])
  })
})

describe('resetNavOpenGroups', () => {
  it('writes NULL to the caller’s own row only', async () => {
    expect(await resetNavOpenGroups('u1')).toEqual({ ok: true })
    expect(db.upserts).toEqual([{ row: { user_id: 'u1', nav_open_groups: null }, opts: { onConflict: 'user_id' } }])
  })

  it('refuses while viewing as someone else', async () => {
    cookieState.present = true
    expect(await resetNavOpenGroups('u1')).toEqual({ error: 'Not saved while viewing as someone else' })
    expect(db.upserts).toEqual([])
  })

  it('a database error comes back short', async () => {
    db.error = { message: 'boom' }
    expect(await resetNavOpenGroups('u1')).toEqual({ error: 'Could not reset the sidebar' })
  })
})
