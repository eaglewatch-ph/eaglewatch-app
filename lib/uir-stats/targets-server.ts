import 'server-only'
import { parseTargets, TARGET_KEYS, DEFAULT_TARGETS, type UirStatsTargets, type AppSettingRow } from './targets'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Db = any

/**
 * Reads the five targets from app_settings. Never throws: a settings read that fails
 * must not take the whole statistics page down, so it falls back to the seeded values.
 * supabase-js resolves errors instead of throwing, and the builder has no .catch().
 */
export async function loadUirStatsTargets(supabase: Db): Promise<UirStatsTargets> {
  const { data, error } = await Promise.resolve(
    supabase.from('app_settings').select('key, value').in('key', Object.values(TARGET_KEYS)),
  )
  if (error || !data) return DEFAULT_TARGETS
  return parseTargets(data as AppSettingRow[])
}
