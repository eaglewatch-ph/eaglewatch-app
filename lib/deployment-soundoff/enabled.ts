// lib/deployment-soundoff/enabled.ts
//
// Two-level gate (kill-switch + per-detachment), pattern-matched to the
// biometrics BIOMETRIC_DAR_RECON_ENABLED flag. Pure — safe to import anywhere.

export function isArrivalSoundoffGloballyEnabled(): boolean {
  return process.env.ARRIVAL_SOUNDOFF_ENABLED === 'true'
}

export function isArrivalSoundoffEnabledForDetachment(
  detachmentFlag: boolean | null | undefined,
): boolean {
  return isArrivalSoundoffGloballyEnabled() && detachmentFlag === true
}

export function arrivalSoundoffLaunchDate(): string {
  // YYYY-MM-DD floor: obligations apply only to AOs effective on/after launch.
  return process.env.ARRIVAL_SOUNDOFF_LAUNCH_DATE || '2026-06-01'
}

/**
 * Look-back window (in PHT days) for the overdue/reminder sweep (backlog
 * small-item #5). The sweep only scans obligations whose `effective_date` falls
 * within the last N days, instead of every obligation since launch each tick —
 * an obligation's actionable life (reminder window → just-overdue) is well under
 * a day, so a few days comfortably covers cron downtime and night shifts that
 * cross midnight while keeping the per-tick scan bounded.
 *
 * Default 3. Kept generous-enough that a freshly-enabled detachment's recent
 * backlog still surfaces (the caution in the backlog), while NOT alert-blasting
 * weeks-old AOs the moment a detachment is switched on. Override via
 * ARRIVAL_SWEEP_LOOKBACK_DAYS (clamped to >= 1).
 */
export function arrivalSweepLookbackDays(): number {
  const raw = parseInt(process.env.ARRIVAL_SWEEP_LOOKBACK_DAYS ?? '', 10)
  return Number.isFinite(raw) && raw >= 1 ? raw : 3
}
