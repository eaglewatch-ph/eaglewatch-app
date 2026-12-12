import { describe, it, expect, vi, beforeEach } from 'vitest'

// Failure caught: a guard blocked (or shown garbage) because the settings row is missing, unreadable or malformed.

let result: { data: unknown; error: { code?: string } | null; status?: number } | 'reject' = { data: null, error: null }

vi.mock('server-only', () => ({}))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    from: () => ({
      select: () => ({
        maybeSingle: async () => {
          if (result === 'reject') throw new Error('network')
          return result
        },
      }),
    }),
  }),
}))

import { loadAccessibilityFormSettings } from '../form-settings-server'
import { DEFAULT_FORM_SETTINGS } from '../form-settings'

beforeEach(() => {
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})

describe('loadAccessibilityFormSettings', () => {
  it('a missing table (or any read error) gives the built-in form, unavailable, with one constant warning', async () => {
    result = { data: null, error: { code: '42P01' } }
    const r = await loadAccessibilityFormSettings()
    expect(r).toMatchObject({ settings: DEFAULT_FORM_SETTINGS, revision: 0, available: false })
    expect(console.warn).toHaveBeenCalledWith('[accessibility-form] settings unavailable; using defaults')
  })

  it('a rejected read gives the built-in form, never a throw', async () => {
    result = 'reject'
    expect(await loadAccessibilityFormSettings()).toMatchObject({ settings: DEFAULT_FORM_SETTINGS, available: false })
  })

  // Failure caught: the admin tab said "not set up yet" for a read that merely failed (and an editor then looked like a fresh start).
  it('loadFailed tells a failed read (error or rejection) from a table that is not set up; neither throws', async () => {
    result = { data: null, error: { code: '42P01' } }
    expect((await loadAccessibilityFormSettings()).loadFailed).toBe(false)
    result = { data: null, error: { code: '57014' } }
    expect(await loadAccessibilityFormSettings()).toMatchObject({ loadFailed: true, available: false, settings: DEFAULT_FORM_SETTINGS })
    result = 'reject'
    expect((await loadAccessibilityFormSettings()).loadFailed).toBe(true)
    result = { data: null, error: null, status: 200 }
    expect((await loadAccessibilityFormSettings()).loadFailed).toBe(false)
  })

  // Failure caught: a { status: 0, data: null, error: null } transport failure looked like an empty table, so the editor opened at revision 0 with Save enabled.
  it('a status-0 response with no data is a failed read, not an empty table', async () => {
    result = { data: null, error: null, status: 0 }
    expect(await loadAccessibilityFormSettings()).toMatchObject({ loadFailed: true, available: false })
  })

  it('an empty table is the built-in form at revision 0 and Save stays allowed', async () => {
    result = { data: null, error: null }
    expect(await loadAccessibilityFormSettings()).toMatchObject({ settings: DEFAULT_FORM_SETTINGS, revision: 0, available: true })
  })

  it('a malformed stored value is neutralised per key', async () => {
    result = { data: { settings: { title: 5, fields: { city: { label: 'Lungsod' } } }, revision: 2, updated_at: '2026-11-24T00:00:00Z', updated_by: null }, error: null }
    const r = await loadAccessibilityFormSettings()
    expect(r.settings.title).toBe(DEFAULT_FORM_SETTINGS.title)
    expect(r.settings.fields.city.label).toBe('Lungsod')
    expect(r).toMatchObject({ revision: 2, available: true })
  })
})
