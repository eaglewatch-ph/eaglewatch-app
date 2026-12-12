// app_settings is admin-RLS, so targets are read with the service role and PASSED
// into the RPC (p.targets) — an SA's session would otherwise read none. Same
// pattern as lib/doc201/backlog-target-server.ts. Ruling 3 (AMENDMENTS): kept as
// one module — vitest.config.ts aliases 'server-only' to a stub, so importing
// this file from a test works; no targets-pure.ts split is needed.
import 'server-only'
import { createAdminClient } from '@/lib/supabase/admin'
import { DEFAULT_TARGETS, type Targets } from './types'

export const TARGET_KEYS: Record<keyof Targets, string> = {
  resolve_days: 'ci_stats.target.resolve_days', resolved_within_share: 'ci_stats.target.resolved_within_share', email_days: 'ci_stats.target.email_days',
  filed_within_24h: 'ci_stats.target.filed_within_24h', cctv_form: 'ci_stats.target.cctv_form', photo_rate: 'ci_stats.target.photo_rate', time_spent: 'ci_stats.target.time_spent',
  delivery_lag_from: 'ci_stats.delivery_lag_from',
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/

/**
 * True only for a real Gregorian calendar date. The single predicate used on
 * BOTH sides of delivery_lag_from: the write side (saveCiStatsTargets, which
 * imports this) and the read side (resolveTargets, right below). Both matter
 * — `loadCiTargets()` feeds this value into `p.targets` on every ci_stats() /
 * ci_stats_now() call, and the RPC casts it straight to `::date`
 * (20260905131000_ci_stats_rpc.sql). A calendar-invalid value like
 * '2026-13-01' throws 22008 there, on every page load and export for every
 * viewer — not just whoever wrote the row. Regex alone is not enough: JS
 * Date SILENTLY rolls an out-of-range day/month over (2026-02-30 becomes
 * 2026-03-02), so a naive `!isNaN(new Date(s).getTime())` check would still
 * let it through — verify the round-trip instead.
 */
export function isRealCalendarDate(s: string): boolean {
  if (!DATE_RE.test(s)) return false
  const year = Number(s.slice(0, 4))
  if (year < 1) return false
  const d = new Date(`${s}T12:00:00Z`)
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s
}

/** Pure: resolve every target from raw app_settings rows, defaulting anything missing or malformed. */
export function resolveTargets(rows: { key: string; value: string | null }[]): Targets {
  const byKey = new Map(rows.map((r) => [r.key, r.value]))
  const num = (k: keyof Targets) => { const v = Number(byKey.get(TARGET_KEYS[k])); return Number.isFinite(v) && byKey.get(TARGET_KEYS[k]) != null ? v : DEFAULT_TARGETS[k] as number }
  const lag = byKey.get(TARGET_KEYS.delivery_lag_from)
  return {
    resolve_days: num('resolve_days'), resolved_within_share: num('resolved_within_share'), email_days: num('email_days'), filed_within_24h: num('filed_within_24h'),
    cctv_form: num('cctv_form'), photo_rate: num('photo_rate'), time_spent: num('time_spent'),
    delivery_lag_from: lag && isRealCalendarDate(lag) ? lag : DEFAULT_TARGETS.delivery_lag_from,
  }
}

export async function loadCiTargets(): Promise<Targets> {
  try {
    const sb = createAdminClient()
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data } = await (sb as any).from('app_settings').select('key, value').in('key', Object.values(TARGET_KEYS))
    return resolveTargets((data ?? []) as { key: string; value: string | null }[])
  } catch { return DEFAULT_TARGETS }
}
