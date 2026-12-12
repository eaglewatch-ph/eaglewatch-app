import 'server-only'
import type { SupabaseClient } from '@supabase/supabase-js'

export const DISCIPLINE_AUTONUDGE_ENABLED_KEY = 'discipline_autonudge_enabled'
export const DISCIPLINE_AUTONUDGE_DAYS_KEY = 'discipline_autonudge_days'
export const DISCIPLINE_ESCALATION_DAYS_KEY = 'discipline_escalation_days'

export const DISCIPLINE_AUTONUDGE_DAYS_DEFAULT = 3
export const DISCIPLINE_ESCALATION_DAYS_DEFAULT = 3

/** Pure: an app_settings boolean. Canonical storage is 'true'/'false', but the
 *  shared valueless <Toggle> checkbox submits 'on' — accept it too. */
export function parseAutonudgeEnabled(raw: string | null | undefined): boolean {
  return raw === 'true' || raw === 'on'
}

/** Pure: coerce a raw app_settings value to a day-COUNT in 1–60, else `fallback`. */
export function parseDayCount(raw: string | null | undefined, fallback: number): number {
  const n = Number(raw)
  if (!Number.isFinite(n)) return fallback
  const rounded = Math.round(n)
  return rounded >= 1 && rounded <= 60 ? rounded : fallback
}

/** Read the auto-nudge config (enabled flag + filed-day threshold). One round-trip. */
export async function getDisciplineAutonudgeSettings(
  supabase: SupabaseClient,
): Promise<{ enabled: boolean; days: number }> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data } = await (supabase as any)
    .from('app_settings')
    .select('key, value')
    .in('key', [DISCIPLINE_AUTONUDGE_ENABLED_KEY, DISCIPLINE_AUTONUDGE_DAYS_KEY])
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const map = new Map<string, string>((data ?? []).map((r: any) => [r.key, r.value]))
  return {
    enabled: parseAutonudgeEnabled(map.get(DISCIPLINE_AUTONUDGE_ENABLED_KEY) ?? null),
    days: parseDayCount(map.get(DISCIPLINE_AUTONUDGE_DAYS_KEY) ?? null, DISCIPLINE_AUTONUDGE_DAYS_DEFAULT),
  }
}

/** Read the escalation threshold (days since the case's auto_nudge). */
export async function getDisciplineEscalationDays(supabase: SupabaseClient): Promise<number> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data } = await (supabase as any)
    .from('app_settings')
    .select('value')
    .eq('key', DISCIPLINE_ESCALATION_DAYS_KEY)
    .maybeSingle()
  return parseDayCount(data?.value ?? null, DISCIPLINE_ESCALATION_DAYS_DEFAULT)
}
