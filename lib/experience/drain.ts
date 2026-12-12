// lib/experience/drain.ts
// Experience-drain thresholds for the trailing-30-day net (years).
// Calibrated 2026-07-22 against the real 12-month trend (lib/experience flow math):
//   organic monthly drain ~ -25 to -80 net-yrs; trailing-30d now -81.
//   (The 2026-05 -5,855 spike is a one-time bulk backfill of 4,467 terminal
//    episodes on 2026-05-27; Aug-2025..Apr-2026 zero-loss months are missing
//    data, not retention — the episode model post-dates them.) Thresholds are
//   multiples of the worst ORGANIC month with margin, so the rule reads ok at
//   the current -81 baseline and only fires on abnormal drain.
//   These constants are now the FALLBACK only: the monthly
//   /api/cron/experience-drain-recalibrate cron owns keeping them current,
//   recomputing from real organic episode data (lib/experience/recalibrate.ts)
//   and writing the result to app_settings; resolveDrainThresholds() below
//   reads the stored values with these constants as fallback.
import type { Severity } from '@/lib/dashboard/anomalies/thresholds'

/** Warn when trailing-30d net experience drops below this (yrs). ~1.5x worst organic month. */
export const DRAIN_WARN_NET_YEARS = -120

/** Danger when trailing-30d net drops below this (yrs). ~3x; a mass experience-loss event. */
export const DRAIN_DANGER_NET_YEARS = -240

export type DrainThresholds = { warn: number; danger: number }

export const DEFAULT_DRAIN_THRESHOLDS: DrainThresholds = {
  warn: DRAIN_WARN_NET_YEARS,
  danger: DRAIN_DANGER_NET_YEARS,
}

/** app_settings keys written by /api/cron/experience-drain-recalibrate (auto-
 *  calibration) and by the drain-calibration admin panel's manual override
 *  (app/dashboard/admin/human-resources/experience/drain-calibration/actions.ts). */
export const DRAIN_SETTINGS_KEYS = {
  warn: 'experience_drain_warn_net_years',
  danger: 'experience_drain_danger_net_years',
  recalibratedAt: 'experience_drain_recalibrated_at',
  basis: 'experience_drain_recal_basis',
  overrideWarn: 'experience_drain_override_warn_net_years',
  overrideDanger: 'experience_drain_override_danger_net_years',
  overrideSetAt: 'experience_drain_override_set_at',
} as const

/** Which value is actually in force. 'manual' always wins when a valid
 *  override is stored — that's the whole point of an admin override. */
export type DrainThresholdSource = 'manual' | 'auto' | 'default'

export type DrainOverride = { warn: number; danger: number; setAt: string | null }

export type ResolvedDrainThresholds = {
  /** The EFFECTIVE thresholds — manual override, else auto-calibration, else default. */
  thresholds: DrainThresholds
  source: DrainThresholdSource
  /** Whether the auto-calibration cron has ever successfully stored a value —
   *  independent of whether a manual override is currently winning. */
  calibrated: boolean
  calibratedAt: string | null
  /** Present iff a valid manual override is stored (implies source === 'manual'). */
  override: DrainOverride | null
}

function parsePair(map: Record<string, string>, warnKey: string, dangerKey: string): DrainThresholds | null {
  const warn = parseInt(map[warnKey] ?? '', 10)
  const danger = parseInt(map[dangerKey] ?? '', 10)
  const valid = Number.isFinite(warn) && Number.isFinite(danger) && warn < 0 && danger < warn
  return valid ? { warn, danger } : null
}

/** Auto-calibration only (ignores any manual override) — what the
 *  recalibration cron itself last stored. Used by the cron to detect a REAL
 *  change vs. its own last write (see lib/experience/recalibrate.ts
 *  decideRecalNotification), and internally by resolveDrainThresholds. */
export function resolveAutoDrainThresholds(
  rows: { key: string; value: string }[],
): { thresholds: DrainThresholds; calibrated: boolean; calibratedAt: string | null } {
  const map = Object.fromEntries(rows.map(r => [r.key, r.value]))
  const pair = parsePair(map, DRAIN_SETTINGS_KEYS.warn, DRAIN_SETTINGS_KEYS.danger)
  if (!pair) return { thresholds: DEFAULT_DRAIN_THRESHOLDS, calibrated: false, calibratedAt: null }
  return { thresholds: pair, calibrated: true, calibratedAt: map[DRAIN_SETTINGS_KEYS.recalibratedAt] ?? null }
}

/** Pure resolver over app_settings rows (arrival-settings pattern). Precedence:
 *  a valid manual override > a valid auto-calibration > the hand-calibrated
 *  defaults. Each pair must independently parse, be negative, and satisfy
 *  danger < warn — else that tier is treated as absent and resolution falls
 *  through to the next one. */
export function resolveDrainThresholds(rows: { key: string; value: string }[]): ResolvedDrainThresholds {
  const map = Object.fromEntries(rows.map(r => [r.key, r.value]))
  const auto = resolveAutoDrainThresholds(rows)
  const overridePair = parsePair(map, DRAIN_SETTINGS_KEYS.overrideWarn, DRAIN_SETTINGS_KEYS.overrideDanger)
  if (overridePair) {
    return {
      thresholds: overridePair,
      source: 'manual',
      calibrated: auto.calibrated,
      calibratedAt: auto.calibratedAt,
      override: { ...overridePair, setAt: map[DRAIN_SETTINGS_KEYS.overrideSetAt] ?? null },
    }
  }
  if (auto.calibrated) {
    return { thresholds: auto.thresholds, source: 'auto', calibrated: true, calibratedAt: auto.calibratedAt, override: null }
  }
  return { thresholds: DEFAULT_DRAIN_THRESHOLDS, source: 'default', calibrated: false, calibratedAt: null, override: null }
}

/** Severity for a trailing-30d net-years value. Boundaries: >= warn => ok. */
export function experienceDrainSeverity(net: number, t: DrainThresholds = DEFAULT_DRAIN_THRESHOLDS): Severity {
  if (net < t.danger) return 'danger'
  if (net < t.warn) return 'warn'
  return 'ok'
}
