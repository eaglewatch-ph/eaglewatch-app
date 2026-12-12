// lib/experience/recalibrate-from-data.ts
//
// Thin glue shared by the monthly recalibration cron
// (app/api/cron/experience-drain-recalibrate) and the drain-calibration admin
// panel's read-only "computed recommendation" preview
// (app/dashboard/admin/human-resources/experience/drain-calibration). Both
// MUST derive the same recommendation from the same organic-month math — a
// panel that shows "the cron would recommend X" when the cron itself would
// compute something else would be worse than showing nothing.
//
// Pure over an already-loaded ExperienceData slice (no I/O of its own), so
// the cron and the panel can each load data however suits them (the panel
// reuses data it already fetched for its trailing-30d figure; the cron loads
// fresh) and still share this one code path.
import { completeOrganicMonths, monthlyOrganicNets, computeDrainThresholds, type RecalResult } from './recalibrate'
import { gainedRows, lostRows } from './flow'
import type { ExperienceData } from './load'

// Last calendar day of month `m` ('YYYY-MM'), as 'YYYY-MM-DD'.
function lastDayOfMonth(m: string): string {
  const [y, mo] = m.split('-').map(Number)
  return new Date(Date.UTC(y, mo, 0, 12)).toISOString().slice(0, 10)
}

export function recalibrationPreview(
  data: Pick<ExperienceData, 'today' | 'gainedEpisodes' | 'lostEpisodes' | 'factsById'>,
): RecalResult {
  const months = completeOrganicMonths(data.today)
  const noop = () => ''
  // gainedRows/lostRows dedupe to ONE hire / ONE terminal exit per guard PER
  // WINDOW (by design — see the cron route's original comment). Computing
  // that once over the whole tracking window would drop intermediate churn
  // cycles, under-counting some months' organic drain — compute per organic
  // month and concatenate instead.
  const gainedAll: ReturnType<typeof gainedRows> = []
  const lostAll: ReturnType<typeof lostRows> = []
  for (const m of months) {
    const win = { start: `${m}-01`, end: lastDayOfMonth(m) }
    gainedAll.push(...gainedRows(data.gainedEpisodes, data.factsById, win, 'ew', data.today, noop, () => null, noop))
    lostAll.push(...lostRows(data.lostEpisodes, data.factsById, win, 'ew', noop, () => null, noop))
  }
  const nets = monthlyOrganicNets(gainedAll, lostAll, months)
  return computeDrainThresholds(nets)
}
