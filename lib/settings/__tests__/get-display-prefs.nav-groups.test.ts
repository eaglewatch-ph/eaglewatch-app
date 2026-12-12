import { describe, expect, it, vi } from 'vitest'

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

describe('getDisplayPrefs — saved sidebar groups', () => {
  it('reads nav_open_groups with the other prefs (one query) and keeps known labels only', async () => {
    db.row = { default_landing_path: null, table_density: 'compact', theme: 'dark', nav_open_groups: ['Security Assistant', 'Gone Group'] }
    const p = await getDisplayPrefs()
    expect(db.cols).toContain('nav_open_groups')
    expect(p.navOpenGroups).toEqual(['Security Assistant'])
    expect(p.tableDensity).toBe('compact')
  })

  it('a row that never saved groups reads as null (current page decides)', async () => {
    db.row = { default_landing_path: null, table_density: 'comfortable', theme: 'system', nav_open_groups: null }
    expect((await getDisplayPrefs()).navOpenGroups).toBeNull()
  })
})

describe('getDisplayPrefs — single-key shortcuts', () => {
  it('reads single_key_shortcuts with the other prefs; only an explicit false turns them off', async () => {
    db.row = { default_landing_path: null, table_density: 'comfortable', theme: 'system', nav_open_groups: null, single_key_shortcuts: false }
    const off = await getDisplayPrefs()
    expect(db.cols).toContain('single_key_shortcuts')
    expect(off.singleKeyShortcuts).toBe(false)
    db.row = { default_landing_path: null, table_density: 'comfortable', theme: 'system', nav_open_groups: null }
    expect((await getDisplayPrefs()).singleKeyShortcuts).toBe(true)
  })
})
