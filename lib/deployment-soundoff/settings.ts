// lib/deployment-soundoff/settings.ts
//
// Pure resolver for the three owner-tunable Arrival Sound-off knobs stored in
// app_settings, plus per-detachment window precedence. No DB, no clock — the
// page, reader, and sweep all resolve identically through here. Built-in
// defaults mirror the constants in arrival-status.ts (120 grace / 30 reminder)
// and the escalation default (2h).

export const ARRIVAL_SETTINGS_KEYS = {
  escalationHours: 'arrival_escalation_hours',
  defaultGraceMinutes: 'arrival_default_grace_minutes',
  defaultReminderMinutes: 'arrival_default_reminder_minutes',
  defaultEscalationTier1Minutes: 'arrival_default_escalation_tier1_minutes',
  defaultEscalationTier2Minutes: 'arrival_default_escalation_tier2_minutes',
} as const

export type ArrivalDefaults = {
  graceMinutes: number
  reminderMinutes: number
  escalationHours: number
  tier1Minutes: number
  tier2Minutes: number
}

const BUILTIN: ArrivalDefaults = { graceMinutes: 120, reminderMinutes: 30, escalationHours: 2, tier1Minutes: 120, tier2Minutes: 1440 }
const GRACE_BOUNDS = [0, 1440] as const     // ≤ 24h
const REMINDER_BOUNDS = [0, 240] as const    // ≤ 4h
const ESCALATION_BOUNDS = [1, 72] as const   // 1h..3d
const TIER_BOUNDS = [1, 10080] as const      // 1 min..7 days

/** Parse+clamp an integer-ish value; return `fallback` if absent/NaN/out-of-range. */
function clampInt(raw: string | number | null | undefined, lo: number, hi: number, fallback: number): number {
  const n = typeof raw === 'number' ? raw : parseInt(raw ?? '', 10)
  if (!Number.isFinite(n) || n < lo || n > hi) return fallback
  return n
}

export function resolveArrivalDefaults(rows: { key: string; value: string }[]): ArrivalDefaults {
  const map = Object.fromEntries(rows.map((r) => [r.key, r.value]))
  return {
    graceMinutes: clampInt(map[ARRIVAL_SETTINGS_KEYS.defaultGraceMinutes], GRACE_BOUNDS[0], GRACE_BOUNDS[1], BUILTIN.graceMinutes),
    reminderMinutes: clampInt(map[ARRIVAL_SETTINGS_KEYS.defaultReminderMinutes], REMINDER_BOUNDS[0], REMINDER_BOUNDS[1], BUILTIN.reminderMinutes),
    escalationHours: clampInt(map[ARRIVAL_SETTINGS_KEYS.escalationHours], ESCALATION_BOUNDS[0], ESCALATION_BOUNDS[1], BUILTIN.escalationHours),
    tier1Minutes: clampInt(map[ARRIVAL_SETTINGS_KEYS.defaultEscalationTier1Minutes], TIER_BOUNDS[0], TIER_BOUNDS[1], BUILTIN.tier1Minutes),
    tier2Minutes: clampInt(map[ARRIVAL_SETTINGS_KEYS.defaultEscalationTier2Minutes], TIER_BOUNDS[0], TIER_BOUNDS[1], BUILTIN.tier2Minutes),
  }
}

/** Per-detachment override → global default. Out-of-range detachment values are
 *  ignored (fall back to the global). */
export function resolveEffectiveWindows(
  detachment: { arrival_grace_minutes: number | null; arrival_reminder_minutes: number | null },
  globals: ArrivalDefaults,
): { graceMinutes: number; reminderMinutes: number } {
  const grace = detachment.arrival_grace_minutes
  const reminder = detachment.arrival_reminder_minutes
  return {
    graceMinutes: (grace != null && grace >= GRACE_BOUNDS[0] && grace <= GRACE_BOUNDS[1]) ? grace : globals.graceMinutes,
    reminderMinutes: (reminder != null && reminder >= REMINDER_BOUNDS[0] && reminder <= REMINDER_BOUNDS[1]) ? reminder : globals.reminderMinutes,
  }
}

/** Per-detachment escalation-tier override → global default. Out-of-range
 *  detachment values fall back to the global. Minutes are measured FROM THE
 *  ARRIVAL DEADLINE. */
export function resolveEffectiveEscalation(
  detachment: { arrival_escalation_tier1_minutes: number | null; arrival_escalation_tier2_minutes: number | null },
  globals: ArrivalDefaults,
): { tier1Minutes: number; tier2Minutes: number } {
  const t1 = detachment.arrival_escalation_tier1_minutes
  const t2 = detachment.arrival_escalation_tier2_minutes
  return {
    tier1Minutes: (t1 != null && t1 >= TIER_BOUNDS[0] && t1 <= TIER_BOUNDS[1]) ? t1 : globals.tier1Minutes,
    tier2Minutes: (t2 != null && t2 >= TIER_BOUNDS[0] && t2 <= TIER_BOUNDS[1]) ? t2 : globals.tier2Minutes,
  }
}

export const ARRIVAL_CHRONIC_KEYS = {
  missedThreshold: 'arrival_chronic_missed_threshold',
  windowDays: 'arrival_chronic_window_days',
} as const

export type ChronicThreshold = { missedThreshold: number; windowDays: number }

const CHRONIC_BUILTIN: ChronicThreshold = { missedThreshold: 3, windowDays: 30 }
const MISSED_BOUNDS = [1, 30] as const
const WINDOW_BOUNDS = [7, 120] as const

/** Resolve the owner-tunable chronic gate from app_settings rows, clamping to
 *  bounds and falling back to the built-in 3-missed-in-30-days default. */
export function resolveChronicThreshold(rows: { key: string; value: string }[]): ChronicThreshold {
  const map = Object.fromEntries(rows.map((r) => [r.key, r.value]))
  return {
    missedThreshold: clampInt(map[ARRIVAL_CHRONIC_KEYS.missedThreshold], MISSED_BOUNDS[0], MISSED_BOUNDS[1], CHRONIC_BUILTIN.missedThreshold),
    windowDays: clampInt(map[ARRIVAL_CHRONIC_KEYS.windowDays], WINDOW_BOUNDS[0], WINDOW_BOUNDS[1], CHRONIC_BUILTIN.windowDays),
  }
}
