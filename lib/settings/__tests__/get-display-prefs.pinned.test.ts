import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ADMIN_PAGES } from '@/lib/cmdk/pages'
import { DEFAULT_DISPLAY_PREFS } from '../display-prefs'

vi.mock('server-only', () => ({}))
const db = vi.hoisted(() => ({ cols: '', row: null as Record<string, unknown> | null }))
vi.mock('@/lib/auth', () => ({ getAuthUser: async () => ({ id: 'u1' }), getMyProfile: async () => null }))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    from: () => ({
      select: (cols: string) => {
        db.cols = cols
        return { eq: () => ({ maybeSingle: async () => ({ data: db.row }) }) }
      },
    }),
  }),
}))

import { getDisplayPrefs } from '../get-display-prefs'

const known = ADMIN_PAGES[0].href
const base = { default_landing_path: null, table_density: 'comfortable', theme: 'system', nav_open_groups: null }
beforeEach(() => { db.cols = ''; db.row = null })

describe('getDisplayPrefs — favourite pages', () => {
  it('reads pinned_pages with the other prefs (one query)', async () => {
    db.row = { ...base, pinned_pages: [known] }
    await getDisplayPrefs()
    expect(db.cols).toContain('pinned_pages')
  })

  it('keeps known hrefs only', async () => {
    db.row = { ...base, pinned_pages: [known, '/nope'] }
    expect((await getDisplayPrefs()).pinnedPages).toEqual([known])
  })

  it('a NULL column reads as []', async () => {
    db.row = { ...base, pinned_pages: null }
    expect((await getDisplayPrefs()).pinnedPages).toEqual([])
  })

  it('no row at all → the default, which is []', async () => {
    db.row = null
    expect((await getDisplayPrefs()).pinnedPages).toEqual([])
    expect(DEFAULT_DISPLAY_PREFS.pinnedPages).toEqual([])
  })
})
