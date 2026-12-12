// app/api/cron/experience-drain-recalibrate/route.ts
//
// Vercel-Cron (monthly: 1st, 02:15 UTC = 10:15 PHT) that recalibrates the
// experience-drain thresholds from ORGANIC episode flow and stores them in
// app_settings (read back via lib/experience/drain-thresholds.ts; the
// hand-calibrated constants in lib/experience/drain.ts remain the fallback).
// Organic = months from EXIT_TRACKING_START_MONTH through the last complete
// month, excluding exits stamped on the 2026-05-27 bulk-close day. Thin data
// (< 6 complete organic months, or no net-loss month) is a SUCCESSFUL no-op —
// expected until ~Nov 2026 — not a run failure.
//
// Admin notification (2026-07-26, drain-calibration-panel): fires ONLY when
// the recompute actually differs from what THIS cron last stored
// (decideRecalNotification, lib/experience/recalibrate.ts) — never on a
// thin-data refusal, never when the recompute lands on the same numbers a
// second time. A manual override (drain-calibration admin panel) still wins
// for the EFFECTIVE thresholds even when this fires — the notification says
// so rather than implying the alert actually moved.
import { withCronHealth } from '@/lib/cron-health/with-cron-health'
import { experienceDrainRecalibrate } from '@/lib/cron-health/registry'
import { loadExperienceData } from '@/lib/experience/load'
import { recalibrationPreview } from '@/lib/experience/recalibrate-from-data'
import { decideRecalNotification } from '@/lib/experience/recalibrate'
import { DRAIN_SETTINGS_KEYS, resolveAutoDrainThresholds, resolveDrainThresholds } from '@/lib/experience/drain'
import { EXIT_TRACKING_START_MONTH } from '@/lib/experience/constants'
import { notifyAdmins } from '@/lib/notifications/admin-notify'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'
export const maxDuration = 300

const SETTINGS_READ_KEYS = [
  DRAIN_SETTINGS_KEYS.warn, DRAIN_SETTINGS_KEYS.danger,
  DRAIN_SETTINGS_KEYS.overrideWarn, DRAIN_SETTINGS_KEYS.overrideDanger, DRAIN_SETTINGS_KEYS.overrideSetAt,
]

export const GET = withCronHealth(experienceDrainRecalibrate, async (sb) => {
  const since = `${EXIT_TRACKING_START_MONTH}-01`
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const data = await loadExperienceData(sb as any, { since })
  const result = recalibrationPreview(data)

  if (!result.updated) {
    return { updated: false, reason: result.reason, monthsAvailable: result.monthsAvailable }
  }

  // Read what's currently stored BEFORE upserting: `prevAuto` is this cron's
  // own last write (ignores any manual override) — the fair comparison for
  // "did MY calibration change". `resolved` is the full precedence-aware
  // resolution (incl. override), read once from the same rows, so the
  // notification body can say whether a manual override means the EFFECTIVE
  // alert thresholds won't actually move even though the basis just updated.
  const { data: settingsRows, error: settingsErr } = await sb
    .from('app_settings').select('key, value').in('key', SETTINGS_READ_KEYS)
  if (settingsErr) throw new Error(`app_settings read failed: ${settingsErr.message}`)
  const rows = (settingsRows ?? []) as { key: string; value: string }[]
  const prevAuto = resolveAutoDrainThresholds(rows)
  const resolved = resolveDrainThresholds(rows)
  const decision = decideRecalNotification(result, prevAuto.thresholds)

  const now = new Date().toISOString()
  const upsertRows = [
    { key: DRAIN_SETTINGS_KEYS.warn, value: String(result.warn), updated_at: now },
    { key: DRAIN_SETTINGS_KEYS.danger, value: String(result.danger), updated_at: now },
    { key: DRAIN_SETTINGS_KEYS.recalibratedAt, value: now, updated_at: now },
    { key: DRAIN_SETTINGS_KEYS.basis, value: JSON.stringify(result.basis), updated_at: now },
  ]
  const { error } = await sb.from('app_settings').upsert(upsertRows, { onConflict: 'key' })
  if (error) throw new Error(`app_settings upsert failed: ${error.message}`)

  if (decision.notify) {
    const overrideNote = resolved.source === 'manual'
      ? ' A manual override is currently active, so the drain-alert thresholds actually in force are unchanged — this only updates the auto-calibration basis behind it.'
      : ''
    await notifyAdmins({
      allFailed: 'queue',
      type: 'experience.drain_recalibrated',
      priority: 'low',
      title: 'Experience drain thresholds recalibrated',
      body: `Warn ${decision.old.warn} → ${decision.new.warn}, danger ${decision.old.danger} → ${decision.new.danger} net-yrs/30d ` +
        `(worst organic month: ${result.basis.worstMonth.month}, net ${result.basis.worstMonth.net.toFixed(0)} yrs).${overrideNote}`,
      payload: {
        oldWarn: decision.old.warn, oldDanger: decision.old.danger,
        newWarn: decision.new.warn, newDanger: decision.new.danger,
        worstMonth: result.basis.worstMonth, monthsUsed: result.basis.months.length,
        overrideActive: resolved.source === 'manual',
      },
    })
  }

  return {
    updated: true, warn: result.warn, danger: result.danger,
    monthsUsed: result.basis.months.length, worstMonth: result.basis.worstMonth,
    notified: decision.notify,
  }
})
