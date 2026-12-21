// app/dashboard/admin/human-resources/experience/drain-calibration/data.ts
//
// Data for the drain-calibration admin panel: the EFFECTIVE warn/danger
// thresholds + their source (manual override / auto-calibrated / built-in
// default), the freshly-computed recommendation (if enough organic data
// exists), and the current trailing-30d net for context.
//
// Reuses ONE loadExperienceData call for both the recommendation preview and
// the trailing-30d figure — `since` reaches back to EXIT_TRACKING_START_MONTH
// (2026-05), which already covers the last 30 days, so the 30d figure is free
// (no second query).
import 'server-only'
import type { SupabaseClient } from '@supabase/supabase-js'
import { loadExperienceData } from '@/lib/experience/load'
import { assertExperienceRead } from '@/lib/experience/read-error'
import { experienceWindow } from '@/lib/experience/window'
import { gainedRows, lostRows, flowKpis } from '@/lib/experience/flow'
import { recalibrationPreview } from '@/lib/experience/recalibrate-from-data'
import { MIN_ORGANIC_MONTHS, type RecalResult } from '@/lib/experience/recalibrate'
import { DRAIN_SETTINGS_KEYS, resolveDrainThresholds, type ResolvedDrainThresholds } from '@/lib/experience/drain'
import { EXIT_TRACKING_START_MONTH } from '@/lib/experience/constants'

export type DrainCalibrationData = {
  resolved: ResolvedDrainThresholds
  preview: RecalResult
  trailing30dNet: number
  minOrganicMonths: number
}

const SETTINGS_KEYS = [
  DRAIN_SETTINGS_KEYS.warn, DRAIN_SETTINGS_KEYS.danger, DRAIN_SETTINGS_KEYS.recalibratedAt,
  DRAIN_SETTINGS_KEYS.overrideWarn, DRAIN_SETTINGS_KEYS.overrideDanger, DRAIN_SETTINGS_KEYS.overrideSetAt,
]

export async function loadDrainCalibrationData(admin: SupabaseClient): Promise<DrainCalibrationData> {
  const since = `${EXIT_TRACKING_START_MONTH}-01`
  const [data, settingsRes] = await Promise.all([
    loadExperienceData(admin, { since }),
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (admin as any).from('app_settings').select('key, value').in('key', SETTINGS_KEYS),
  ])

  // A failed read must not look like "no override, built-in default": this page's job is to show where the thresholds come from.
  assertExperienceRead(settingsRes, 'app_settings')
  const rows = (settingsRes.data ?? []) as { key: string; value: string }[]
  const resolved = resolveDrainThresholds(rows)
  const preview = recalibrationPreview(data)

  // Trailing-30d net-years — same window/scope the Experience page's ?preset=30d
  // drill and the experience-drain anomaly rule use. Computed from the SAME
  // `data` loaded above (no extra query).
  const win30 = experienceWindow(data.today, { preset: '30d' })
  const noop = () => ''
  const gained30 = gainedRows(data.gainedEpisodes, data.factsById, win30, 'ew', data.today, noop, () => null, noop)
  const lost30 = lostRows(data.lostEpisodes, data.factsById, win30, 'ew', noop, () => null, noop)
  const trailing30dNet = flowKpis(gained30, lost30).netYears

  return { resolved, preview, trailing30dNet, minOrganicMonths: MIN_ORGANIC_MONTHS }
}
