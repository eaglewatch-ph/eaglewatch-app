// lib/experience/drain-override.ts
// Pure validation for the drain-calibration admin panel's manual override
// (app/dashboard/admin/human-resources/experience/drain-calibration). Shared
// by the server action (source of truth) and the client form (instant
// feedback before the round-trip) — one rule, not two copies that can drift.
export type DrainOverrideInput = { warn: number; danger: number }

export type DrainOverrideValidation = { ok: true } | { ok: false; error: string }

/** Both values must be negative, and danger must be STRICTLY more negative
 *  than warn — a danger threshold weaker than (or equal to) warn would
 *  silently disable the danger alert (experienceDrainSeverity checks
 *  `net < danger` after `net < warn`; danger >= warn means that branch can
 *  never fire before warn already did, or fires at the same instant). */
export function validateDrainOverride(input: DrainOverrideInput): DrainOverrideValidation {
  const { warn, danger } = input
  if (!Number.isFinite(warn) || !Number.isFinite(danger)) {
    return { ok: false, error: 'Enter a number for both the warning level and the serious level.' }
  }
  if (warn >= 0) {
    return { ok: false, error: 'The warning level must be below zero (years lost in 30 days).' }
  }
  if (danger >= 0) {
    return { ok: false, error: 'The serious level must be below zero (years lost in 30 days).' }
  }
  if (danger >= warn) {
    return {
      ok: false,
      error: 'The serious level must be lower than the warning level, otherwise the serious alert would never turn on.',
    }
  }
  return { ok: true }
}
