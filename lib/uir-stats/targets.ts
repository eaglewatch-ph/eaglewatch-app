// lib/uir-stats/targets.ts
// The five admin-editable targets (spec §5). Seeded by migration 20260903120000 into
// app_settings; edited at /dashboard/admin/settings/uir-stats-targets. Pure — the
// server reader lives in targets-server.ts so this file stays importable by the client.

export const TARGET_KEYS = {
  perGuardDay: 'uir_stats.target.per_guard_day',
  within24h: 'uir_stats.target.within_24h',
  photoRate: 'uir_stats.target.photo_rate',
  agencyNotifiedRb: 'uir_stats.target.agency_notified_rb',
  pendingAlert: 'uir_stats.target.pending_alert',
} as const

export type UirStatsTargets = {
  /** UIRs per guard-day, e.g. 2.0. */
  perGuardDay: number
  /** Share of decided UIRs decided within 24 h, 0..1. */
  within24h: number
  /** Share of UIRs carrying photos, 0..1. */
  photoRate: number
  /** Share of Red and Blue UIRs with the agency notified, 0..1. */
  agencyNotifiedRb: number
  /** Pending count at which an SA is flagged as over target. */
  pendingAlert: number
}

/** The seeded values. Kept in lockstep with the migration's insert. */
export const DEFAULT_TARGETS: UirStatsTargets = {
  perGuardDay: 2,
  within24h: 0.8,
  photoRate: 0.9,
  agencyNotifiedRb: 1,
  pendingAlert: 50,
}

export type AppSettingRow = { key: string; value: string | null }

function num(raw: string | null | undefined, fallback: number): number {
  if (raw === null || raw === undefined) return fallback
  const trimmed = raw.trim()
  if (!trimmed) return fallback
  const n = Number(trimmed)
  // A negative or non-finite target would render a gauge with no meaning at all.
  return Number.isFinite(n) && n >= 0 ? n : fallback
}

export function parseTargets(rows: AppSettingRow[]): UirStatsTargets {
  const map = new Map(rows.map((r) => [r.key, r.value]))
  return {
    perGuardDay: num(map.get(TARGET_KEYS.perGuardDay), DEFAULT_TARGETS.perGuardDay),
    within24h: num(map.get(TARGET_KEYS.within24h), DEFAULT_TARGETS.within24h),
    photoRate: num(map.get(TARGET_KEYS.photoRate), DEFAULT_TARGETS.photoRate),
    agencyNotifiedRb: num(map.get(TARGET_KEYS.agencyNotifiedRb), DEFAULT_TARGETS.agencyNotifiedRb),
    pendingAlert: num(map.get(TARGET_KEYS.pendingAlert), DEFAULT_TARGETS.pendingAlert),
  }
}
