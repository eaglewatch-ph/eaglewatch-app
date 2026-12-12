import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ADMIN_PAGES } from '@/lib/cmdk/pages'
import { MAX_PINNED_PAGES } from '../pinned-pages'

const db = vi.hoisted(() => ({ user: { id: 'u1' } as { id: string } | null, error: null as { message: string } | null, upserts: [] as Array<{ row: unknown; opts: unknown }>, cookie: false }))
vi.mock('next/headers', () => ({ cookies: async () => ({ has: () => db.cookie }) }))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    auth: { getUser: async () => ({ data: { user: db.user } }) },
    from: (table: string) => ({
      upsert: async (row: unknown, opts: unknown) => { expect(table).toBe('user_preferences'); db.upserts.push({ row, opts }); return { error: db.error } },
    }),
  }),
}))
import { savePinnedPages } from '../pinned-pages-actions'
const a = ADMIN_PAGES[0].href, b = ADMIN_PAGES[1].href
beforeEach(() => { db.user = { id: 'u1' }; db.error = null; db.upserts = []; db.cookie = false })

describe('savePinnedPages', () => {
  it('upserts the sanitized list, in order, to the caller’s own row only', async () => {
    expect(await savePinnedPages('u1', [b, '/nope', a])).toEqual({ ok: true })
    expect(db.upserts).toEqual([{ row: { user_id: 'u1', pinned_pages: [b, a] }, opts: { onConflict: 'user_id' } }])
  })
  it('writes at most MAX_PINNED_PAGES: 14 valid hrefs in → the first 12 reach the database', async () => {
    const fourteen = ADMIN_PAGES.slice(0, 14).map((p) => p.href)
    expect(new Set(fourteen).size, 'fixture: 14 distinct palette pages').toBe(14)
    expect(MAX_PINNED_PAGES).toBe(12)
    expect(await savePinnedPages('u1', fourteen)).toEqual({ ok: true })
    expect(db.upserts).toEqual([{ row: { user_id: 'u1', pinned_pages: fourteen.slice(0, 12) }, opts: { onConflict: 'user_id' } }])
  })
  it('refuses a mismatched owner, impersonation, signed-out, and garbage', async () => {
    expect(await savePinnedPages('u2', [a])).toEqual({ error: 'Signed-in user changed' })
    db.cookie = true
    expect(await savePinnedPages('u1', [a])).toEqual({ error: 'Not saved while viewing as someone else' })
    db.cookie = false; db.user = null
    expect(await savePinnedPages('u1', [a])).toEqual({ error: 'Not authenticated' })
    expect(await savePinnedPages('u1', 'x' as unknown as string[])).toEqual({ error: 'Invalid pages' })
    expect(db.upserts).toEqual([])
  })
  it('a database error comes back short', async () => {
    db.error = { message: 'violates check constraint' }
    expect(await savePinnedPages('u1', [a])).toEqual({ error: "Couldn't save your favourites" })
  })
})
