import { afterEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_DISPLAY_PREFS } from '../display-prefs'

vi.mock('server-only', () => ({}))
const db = vi.hoisted(() => ({ result: { data: null, error: null } as { data: unknown; error: unknown; status?: number } }))
vi.mock('@/lib/auth', () => ({ getAuthUser: async () => ({ id: 'u1' }), getMyProfile: async () => null }))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    from: () => ({ select: () => ({ eq: () => ({ maybeSingle: async () => db.result }) }) }),
  }),
}))

import { getDisplayPrefs, getDisplayPrefsRead } from '../get-display-prefs'

afterEach(() => { vi.restoreAllMocks(); db.result = { data: null, error: null } })

describe('getDisplayPrefs — read failure', () => {
  it('logs the failed read once with a constant message and still returns the defaults', async () => {
    const err = Object.assign(new Error('permission denied'), { code: '42501' })
    db.result = { data: null, error: err }
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    expect(await getDisplayPrefs()).toEqual(DEFAULT_DISPLAY_PREFS)
    expect(spy).toHaveBeenCalledTimes(1)
    expect(spy).toHaveBeenCalledWith('[display-prefs] read failed', { code: '42501', error: err })
  })

  it('a clean read logs nothing', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    await getDisplayPrefs()
    expect(spy).not.toHaveBeenCalled()
  })
})

describe('getDisplayPrefsRead — tells the Settings page the read failed', () => {
  it('a returned error sets readFailed; the prefs are the defaults the layout and landing redirect already use', async () => {
    db.result = { data: null, error: Object.assign(new Error('permission denied'), { code: '42501' }) }
    vi.spyOn(console, 'error').mockImplementation(() => {})
    expect(await getDisplayPrefsRead()).toEqual({ prefs: DEFAULT_DISPLAY_PREFS, readFailed: true })
    expect(await getDisplayPrefs()).toEqual(DEFAULT_DISPLAY_PREFS)
  })

  it('a network failure (status 0, no error object) sets readFailed too, and is logged with constant text', async () => {
    db.result = { data: null, error: null, status: 0 }
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    expect(await getDisplayPrefsRead()).toEqual({ prefs: DEFAULT_DISPLAY_PREFS, readFailed: true })
    expect(spy).toHaveBeenCalledTimes(1)
    expect(spy).toHaveBeenCalledWith('[display-prefs] read failed', { code: undefined, error: null })
  })

  it('a missing row is a legitimate answer (defaults, readFailed false)', async () => {
    expect(await getDisplayPrefsRead()).toEqual({ prefs: DEFAULT_DISPLAY_PREFS, readFailed: false })
  })

  it('a stored row reads through with readFailed false', async () => {
    db.result = { data: { default_landing_path: '/dashboard/notifications', table_density: 'compact', theme: 'dark', nav_open_groups: null, single_key_shortcuts: true, pinned_pages: [] }, error: null }
    const read = await getDisplayPrefsRead()
    expect(read.readFailed).toBe(false)
    expect(read.prefs).toMatchObject({ defaultLandingPath: '/dashboard/notifications', tableDensity: 'compact' })
    expect(await getDisplayPrefs()).toEqual(read.prefs)
  })
})
