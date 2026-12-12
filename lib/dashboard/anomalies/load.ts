import { createClient } from '@/lib/supabase/server'
import { getAdminAccess } from '@/lib/admin-rbac/access'
import { isAnomalyRuleVisible } from './visibility'
import { addDaysPHT, phtDayBoundsUtc } from '@/lib/datetime/pht'
import { getRequestNow, getRequestTodayPHT } from '@/lib/datetime/request-now'
import { THRESHOLDS } from './thresholds'
import { ANOMALY_RULES } from './registry'
import type { AnomalyResult } from './types'
import { readSoundoffWindow } from './soundoff-window'

export type AnomaliesResult = { results: AnomalyResult[]; asOfMs: number }

export async function getAnomalies(): Promise<AnomaliesResult> {
  const supabase = await createClient()
  const access = await getAdminAccess()
  const today = getRequestTodayPHT()
  const nowMs = getRequestNow()
  const visibleRules = ANOMALY_RULES.filter((r) => isAnomalyRuleVisible(r, access))

  // Shared 7-day soundoff scan — silentRule and understaffedRule both need the
  // distinct set of detachment_ids that appeared in the trailing soundoffHistoryDays
  // window. Running it once here halves the DB round-trips for those two rules.
  // On error: log and pass undefined so each rule falls back to its own query
  // (preserving the existing UNAVAILABLE-on-error behavior). Do NOT pass [] on
  // error — an empty array would silently suppress all silent/understaffed items.
  let soundoffParticipantIds: string[] | undefined
  try {
    const historyStartDate = addDaysPHT(today, -THRESHOLDS.soundoffHistoryDays)
    const { gteUtc: historyGte } = phtDayBoundsUtc(historyStartDate)
    // Every page — a plain select stopped at 1,000 of ~2,700 rows (soundoff-window.ts).
    const { data, error } = await readSoundoffWindow<{ detachment_id: string | null }>(supabase as any, 'detachment_id', historyGte)
    if (error) {
      console.warn('[getAnomalies] shared soundoff scan failed — rules will self-fetch', { error })
    } else {
      soundoffParticipantIds = Array.from(
        new Set<string>(
          (data ?? [])
            .map((r: { detachment_id: string | null }) => r.detachment_id)
            .filter((id: string | null): id is string => id !== null),
        ),
      )
    }
  } catch (err) {
    console.warn('[getAnomalies] shared soundoff scan threw — rules will self-fetch:', err)
  }

  const settled = await Promise.allSettled(
    visibleRules.map((r) =>
      r.compute({ supabase: supabase as any, today, nowMs, soundoffParticipantIds }),
    ),
  )
  const results: AnomalyResult[] = settled.map((s, i) => {
    if (s.status === 'fulfilled') return s.value
    const r = visibleRules[i]
    return { key: r.key, label: r.label, count: 0, severity: 'ok', items: [], drillHref: '#', classification: r.classification, unavailable: true }
  })
  return { results, asOfMs: nowMs }
}
