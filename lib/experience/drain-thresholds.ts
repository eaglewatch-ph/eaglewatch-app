// lib/experience/drain-thresholds.ts
import 'server-only'
import { createAdminClient } from '@/lib/supabase/admin'
import { DRAIN_SETTINGS_KEYS, resolveDrainThresholds, type ResolvedDrainThresholds, DEFAULT_DRAIN_THRESHOLDS } from './drain'

/** Read the (possibly auto-calibrated) drain thresholds from app_settings.
 *  Always reads via the service-role admin client — `app_settings` RLS is
 *  admin-role-only, so reading through a caller-supplied client meant a
 *  non-admin evaluation context (e.g. an anomaly rule running under a
 *  non-admin session) would silently fall back to defaults while an admin
 *  context saw the calibrated values, letting two evaluators disagree on
 *  severity. Reading via the admin client makes every evaluator resolve
 *  identically; any read failure still falls back to the hand-calibrated
 *  defaults — thresholds must never take a page down. */
const FALLBACK: ResolvedDrainThresholds = {
  thresholds: DEFAULT_DRAIN_THRESHOLDS, source: 'default', calibrated: false, calibratedAt: null, override: null,
}

export async function loadDrainThresholds(): Promise<ResolvedDrainThresholds> {
  try {
    const sb = createAdminClient()
    const { data, error } = await sb
      .from('app_settings')
      .select('key, value')
      .in('key', [
        DRAIN_SETTINGS_KEYS.warn, DRAIN_SETTINGS_KEYS.danger, DRAIN_SETTINGS_KEYS.recalibratedAt,
        DRAIN_SETTINGS_KEYS.overrideWarn, DRAIN_SETTINGS_KEYS.overrideDanger, DRAIN_SETTINGS_KEYS.overrideSetAt,
      ])
    if (error) return FALLBACK
    return resolveDrainThresholds((data ?? []) as { key: string; value: string }[])
  } catch {
    return FALLBACK
  }
}
