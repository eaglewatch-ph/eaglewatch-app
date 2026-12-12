import 'server-only'
import { createClient } from '@/lib/supabase/server'
import { DEFAULT_FORM_SETTINGS, resolveFormSettings, type AccessibilityFormSettings } from './form-settings'

export type LoadedFormSettings = {
  settings: AccessibilityFormSettings
  /** 0 = nothing saved yet (the built-in form). The editor sends it back as the expected revision on Save. */
  revision: number
  updatedAt: string | null
  /** The editor's display name; only looked up when `includeEditor` is asked for (the admin tab). */
  updatedBy: string | null
  /** false = the settings could not be used (table not set up yet, or the read failed): the built-in form applies and Save is disabled. */
  available: boolean
  /** true = the read FAILED (an error other than the table not existing, or a rejected read), as opposed to "not set up yet". The admin tab says so; the guard form ignores it. */
  loadFailed: boolean
}

const NOT_SET_UP_CODES = new Set(['42P01', 'PGRST205'])

type SettingsRow = { settings: unknown; revision: number | null; updated_at: string | null; updated_by: string | null }

/**
 * The live form settings through the caller's own session (every signed-in user may read the row). Never throws and never blocks a
 * guard: a read error, a rejected read or a missing table gives the built-in form with `available: false` (one constant-message
 * warning; `loadFailed` is true for a failed read, false for a table that is not set up); an empty table is the built-in form with `available: true` (the first Save inserts the row).
 */
export async function loadAccessibilityFormSettings(opts: { includeEditor?: boolean } = {}): Promise<LoadedFormSettings> {
  const unavailable: LoadedFormSettings = { settings: DEFAULT_FORM_SETTINGS, revision: 0, updatedAt: null, updatedBy: null, available: false, loadFailed: false }
  const failed: LoadedFormSettings = { ...unavailable, loadFailed: true }
  try {
    const supabase = await createClient()
    const { data, error, status } = await supabase
      .from('accessibility_form_settings' as never)
      .select('settings, revision, updated_at, updated_by')
      .maybeSingle()
    // status 0 with no data and no error is a transport failure (the repo's fetchAllRows reads it the same way), not an empty table.
    if (error || (status === 0 && !data)) {
      // Missing table (42P01 / PGRST205) = not set up yet; any other error = a failed read. Either way the same built-in form, never a blocked guard.
      console.warn('[accessibility-form] settings unavailable; using defaults')
      return NOT_SET_UP_CODES.has(error?.code ?? '') ? unavailable : failed
    }
    const row = data as SettingsRow | null
    if (!row) return { ...unavailable, available: true }

    let updatedBy: string | null = null
    if (opts.includeEditor && row.updated_by) {
      const { data: prof } = await supabase.from('profiles').select('full_name').eq('id', row.updated_by).maybeSingle<{ full_name: string | null }>()
      updatedBy = prof?.full_name ?? null
    }
    return {
      settings: resolveFormSettings(row.settings),
      revision: typeof row.revision === 'number' && row.revision > 0 ? row.revision : 0,
      updatedAt: row.updated_at,
      updatedBy,
      available: true,
      loadFailed: false,
    }
  } catch {
    console.warn('[accessibility-form] settings unavailable; using defaults')
    return failed
  }
}
