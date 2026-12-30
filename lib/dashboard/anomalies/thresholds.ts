import { LEADERBOARD_MIN_GUARDS } from '@/lib/accessibility/travel-stats'

export type Severity = 'ok' | 'warn' | 'danger'

export const THRESHOLDS = {
  requestOverdueDays: 3,
  requestNearDeadlineHours: 24,
  fatigueDays: 14,
  violationBacklogDays: 7,
  stalledDisciplineDays: 2,
  sevenDayDecisionWaitDays: 2, // a 7th-day case waiting more than this many PHT days for a decision is flagged
  staleOutNoMovementDays: 7, // guard out by status > 7 days with no movement record = stale
  staleLeadDays: 7,         // website inquiry/application idle > 7 days without a touch = stale
  manhourWarnPct: 15,
  manhourDangerPct: 30,
  soundoffHistoryDays: 7,    // a detachment "participates" if it sounded off within this many days
  // Biometrics staleness. Calibrated to the IMPORT cadence, not to scan
  // freshness: scans reach the DB only when someone uploads the vendor CSV for
  // a payroll period (semi-monthly), so a healthy site's newest scan is
  // routinely ~15 days old the day before its next upload. A 3-day rule would
  // therefore fire on every site, every period. 21 = one full period plus ~5
  // days of upload grace; 45 = two periods missed, i.e. the feed has stopped.
  biometricScanStaleDays: 21,  // warn: no scan received for a full period + grace
  biometricScanDarkDays: 45,   // danger: two cutoffs with no data — the site is dark
  manhourChangeDriftDays: 3, // actual on-duty count must differ from authorized for this many consecutive completed days to flag "manhour change without IDOF"
  assessAfterHourPHT: 9,     // don't assess silent/understaffed before this PHT hour (too early)
  assessBeforeHourPHT: 22,   // or after this (winding down)
  inspectionZeroCheckGraceMin: 60,   // wait 60min after shift end before flagging a zero-check shift
  inspectionBelowTargetFloorPct: 70,   // a site under this is "failing", regardless of its own target_pct
  inspectionBelowTargetStreakDays: 3,  // consecutive applicable days below the floor before we raise it
  accessibilityComplianceMinPct: 80,
  longCommuteMedianMinutes: 120, // site median one-way > 2h (worse than band D) = anomalous
  longCommuteMinGuards: LEADERBOARD_MIN_GUARDS, // one floor shared with the travel-tab leaderboard — can't silently desync
  // Wrong-store sound-off detection. Calibrated on 21,737 rows over 60 days:
  // 74% land within 0.5 km of the store filed against, p95 = 6.8 km. 10 km is
  // comfortably past ordinary GPS drift — nobody is 10 km from their post while
  // signing on. minRows + minFarPct are what separate a real misfile from a
  // bad fix: one far row is noise, but a guard whose sound-offs are ≥60% far
  // has the wrong store locked in as their picker default. Dropping the pct
  // floor re-admits every rover (29 clusters vs 8).
  gpsMisfileMinKm: 10,
  gpsMisfileWindowDays: 45,   // matches v_misfiled_guards' window so the two reports agree
  gpsMisfileMinRows: 3,
  gpsMisfileMinFarPct: 60,
  gpsMisfileLiveDays: 7,      // still filing within this many days = danger, not warn
  // Wrongly-pinned site detection — the store-level counterpart to the above.
  // A far sound-off is ambiguous by itself: either the guard filed at the wrong
  // store, or the STORE's pin is wrong. The split is made per store, not per
  // row. These MUST stay in step with the SQL defaults in
  // `wrongly_pinned_detachments`, which the misfile RPC calls with its own
  // defaults to decide what to suppress.
  pinErrorWindowDays: 45,       // same window as the misfile card so the two agree
  pinErrorMinKm: 1,             // a pin >1 km from where every guard stands is wrong
  pinErrorGuardFarPct: 60,      // a guard counts as "far" once 60% of their rows are out
  pinErrorFarGuardPct: 70,      // ...and the site flags once 70% of its guards are far
  // 🚨 The magnet-store discriminator, and the reason a plain far-guards ratio
  // is not enough. A&F Mall of Asia sorts first in the store picker, so 9 of its
  // 12 guards are far — but they are scattered across Luzon (median spread
  // 15.7 KM), whereas a genuinely mis-pinned site has every guard in one place
  // (1–27 m across all 18 found on 2026-08-27). Without this floor the guard
  // suppresses A&F's four REAL misfile clusters. Do not raise it casually.
  pinErrorMaxSpreadM: 300,
  pinErrorMinRows: 3,
  pinErrorConfirmMinGuards: 2,  // 1 guard can never separate a bad pin from a misfile
} as const

export function severityForManhourPct(pct: number): Severity {
  const a = Math.abs(pct)
  if (a >= THRESHOLDS.manhourDangerPct) return 'danger'
  if (a >= THRESHOLDS.manhourWarnPct) return 'warn'
  return 'ok'
}

/**
 * Returns true when the current PHT hour is within the assessment window for
 * silent/understaffed anomaly rules. Avoids a wall of false red early morning
 * (before guards have had time to submit) or late at night (winding down).
 */
export function withinAssessmentWindow(hourPHT: number): boolean {
  return hourPHT >= THRESHOLDS.assessAfterHourPHT && hourPHT < THRESHOLDS.assessBeforeHourPHT
}
