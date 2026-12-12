// app/dashboard/settings/__tests__/saveDisplayPrefs.test.ts
import { beforeEach, describe, expect, it, vi } from 'vitest'

const upsert = vi.fn() // every column set the action writes (a partial upsert: an existing row keeps the others, a new row takes the column defaults)
const getUser = vi.fn()
const fromSpy = vi.fn() // every table the action touches (a refused call touches none)
const cookieState = vi.hoisted(() => ({ impersonating: false }))
vi.mock('next/headers', () => ({ cookies: async () => ({ has: () => cookieState.impersonating }) }))
const OK_PROFILE = async () => ({ data: { status: 'active', roles: ['admin'] }, error: null })
const state = { profile: OK_PROFILE as () => Promise<unknown> }
const profileReads = vi.fn()

vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    auth: { getUser },
    from: (table: string) => (fromSpy(table), table) === 'profiles'
      ? { select: () => ({ eq: () => ({ maybeSingle: () => { profileReads(); return state.profile() } }) }) }
      : { upsert: (row: unknown, opts: unknown) => upsert(row, opts) },
  }),
}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))

import { revalidatePath } from 'next/cache'
import { saveDisplayPrefs } from '../actions'

const SAVE_FAILED = 'Could not save — check your connection and try again.'

beforeEach(() => {
  state.profile = OK_PROFILE
  profileReads.mockReset()
  fromSpy.mockReset()
  cookieState.impersonating = false
  upsert.mockReset().mockResolvedValue({ error: null })
  getUser.mockReset().mockResolvedValue({ data: { user: { id: 'u1' } } })
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

describe('saveDisplayPrefs — a failed roles read never resets the stored landing page', () => {
  it.each([
    ['a returned error', async () => ({ data: null, error: { code: '57014' } })],
    ['a network failure (status 0)', async () => ({ data: null, error: null, status: 0 })],
    ['a thrown request', async () => { throw new Error('fetch failed') }],
    ['no profile row', async () => ({ data: null, error: null })],
  ])('%s refuses with the retry text and writes nothing', async (_name, read) => {
    state.profile = read
    const res = await saveDisplayPrefs('u1', { defaultLandingPath: '/dashboard/admin/manhour' })
    expect(res).toEqual({ ok: false, error: SAVE_FAILED })
    expect(upsert).not.toHaveBeenCalled()
  })

  it.each(['inactive', 'pending', 'rejected'])('a %s profile refuses with the retry text and writes nothing (activeRolesOf gives [], which must not clear the landing page)', async (status) => {
    state.profile = async () => ({ data: { status, roles: ['admin'] }, error: null })
    const res = await saveDisplayPrefs('u1', { defaultLandingPath: '/dashboard/admin/manhour' })
    expect(res).toEqual({ ok: false, error: SAVE_FAILED })
    expect(upsert).not.toHaveBeenCalled()
  })

  it('a good read stores the landing page the role may use', async () => {
    const res = await saveDisplayPrefs('u1', { defaultLandingPath: '/dashboard/admin/manhour' })
    expect(res).toEqual({ ok: true })
    expect(upsert.mock.calls[0][0]).toMatchObject({ user_id: 'u1', default_landing_path: '/dashboard/admin/manhour' })
  })
})

describe('saveDisplayPrefs — writes only the fields it was given', () => {
  it('density alone writes density (no landing, no theme) and does not even read roles', async () => {
    const res = await saveDisplayPrefs('u1', { tableDensity: 'compact' })
    expect(res).toEqual({ ok: true })
    const row = upsert.mock.calls[0][0]
    expect(row).toMatchObject({ user_id: 'u1', table_density: 'compact' })
    expect(Object.keys(row).sort()).toEqual(['table_density', 'updated_at', 'user_id'])
    expect(upsert.mock.calls[0][1]).toEqual({ onConflict: 'user_id' })
    expect(profileReads).not.toHaveBeenCalled()
  })

  it('an explicit null landing clears it (role home); undefined keeps it', async () => {
    await saveDisplayPrefs('u1', { defaultLandingPath: null })
    const row = upsert.mock.calls[0][0]
    expect('default_landing_path' in row).toBe(true)
    expect(row.default_landing_path).toBeNull()
    expect('table_density' in row).toBe(false)
    expect('theme' in row).toBe(false)
  })

  it('theme alone writes theme only', async () => {
    await saveDisplayPrefs('u1', { theme: 'dark' })
    expect(Object.keys(upsert.mock.calls[0][0]).sort()).toEqual(['theme', 'updated_at', 'user_id'])
  })

  it('an empty save writes nothing but still revalidates the page (every ok result brings fresh props)', async () => {
    const res = await saveDisplayPrefs('u1', {})
    expect(res).toEqual({ ok: true })
    expect(upsert).not.toHaveBeenCalled()
    expect(revalidatePath).toHaveBeenCalledWith('/dashboard/settings')
  })

  it('a database error shows the fixed retry text', async () => {
    upsert.mockResolvedValue({ error: { code: '57014', message: 'canceling statement' } })
    const res = await saveDisplayPrefs('u1', { tableDensity: 'compact' })
    expect(res).toEqual({ ok: false, error: SAVE_FAILED })
  })

  it('not signed in is refused', async () => {
    getUser.mockResolvedValue({ data: { user: null } })
    expect(await saveDisplayPrefs('u1', { tableDensity: 'compact' })).toEqual({ ok: false, error: 'Not authenticated' })
  })
})

describe('saveDisplayPrefs — own-row guard (viewing as someone else)', () => {
  it('refuses while impersonating: guard text, no roles read, no write', async () => {
    cookieState.impersonating = true
    const res = await saveDisplayPrefs('u1', { defaultLandingPath: '/dashboard/admin/manhour', tableDensity: 'compact' })
    expect(res).toEqual({ ok: false, error: 'Not saved while viewing as someone else' })
    expect(fromSpy).not.toHaveBeenCalled()
    expect(profileReads).not.toHaveBeenCalled()
    expect(upsert).not.toHaveBeenCalled()
  })

  it('refuses an empty save too while impersonating (the guard runs first)', async () => {
    cookieState.impersonating = true
    expect(await saveDisplayPrefs('u1', {})).toEqual({ ok: false, error: 'Not saved while viewing as someone else' })
  })

  it('refuses when the form was mounted for another user than the signed-in one', async () => {
    const res = await saveDisplayPrefs('someone-else', { tableDensity: 'compact' })
    expect(res).toEqual({ ok: false, error: 'Signed-in user changed' })
    expect(fromSpy).not.toHaveBeenCalled()
    expect(upsert).not.toHaveBeenCalled()
  })
})
