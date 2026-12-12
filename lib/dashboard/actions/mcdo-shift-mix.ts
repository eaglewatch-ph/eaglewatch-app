'use server'

import { createClient } from '@/lib/supabase/server'
import { requireAdmin } from '@/lib/auth'
import { loadShiftRollup, loadShiftTrend } from '@/lib/store-shifts/load-shift-rollup'
import { MCDO_CONFIG } from '@/lib/store-shifts/clients'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import { addDaysPHT } from '@/lib/datetime/pht'

export type McdoShiftMixCardData = {
  totalPosts: number
  dayPosts: number
  nightPosts: number
  distinctStores: number
  manHours: number
  vacancies: number
  dqCount: number
  /** Combined-region daily total-posts series (oldest→newest) for the sparkline. */
  spark: Array<number | null>
  severity: 'ok' | 'warn' | 'danger'
  asOfMs: number
}

export async function getMcdoShiftMixData(): Promise<McdoShiftMixCardData> {
  await requireAdmin()
  const supabase = await createClient()
  const today = getRequestTodayPHT()
  const [roll, trend] = await Promise.all([
    loadShiftRollup(supabase, MCDO_CONFIG),
    loadShiftTrend(supabase, MCDO_CONFIG, { from: addDaysPHT(today, -29), to: today, regions: 'combined' }),
  ])
  const manHours = roll.agg.manHours.find((m) => m.region === 'Combined')?.cell.total ?? 0
  const vacancies = roll.agg.vacancies
  const severity = vacancies >= 5 ? 'danger' : vacancies >= 1 ? 'warn' : 'ok'
  return {
    totalPosts: roll.summary.totalPosts,
    dayPosts: roll.dayPosts,
    nightPosts: roll.nightPosts,
    distinctStores: roll.summary.distinctStores,
    manHours,
    vacancies,
    dqCount: roll.dq.length,
    spark: trend.map((t) => t.totalPosts),
    severity,
    asOfMs: Date.now(),
  }
}
