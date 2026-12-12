'use server'

import { createClient } from '@/lib/supabase/server'
import { requireAdmin } from '@/lib/auth'
import { loadShiftRollup, loadShiftTrend } from '@/lib/store-shifts/load-shift-rollup'
import { PS_CONFIG } from '@/lib/store-shifts/clients'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import { addDaysPHT } from '@/lib/datetime/pht'

export type PsShiftMixCardData = {
  totalPosts: number
  distinctStores: number
  manHours: number // authorized (IDOF) — PS is fallback-basis
  netRelievers: number
  vacancies: number
  dqCount: number
  spark: Array<number | null>
  severity: 'ok' | 'warn' | 'danger'
  asOfMs: number
}

export async function getPsShiftMixData(): Promise<PsShiftMixCardData> {
  await requireAdmin()
  const supabase = await createClient()
  const today = getRequestTodayPHT()
  const [roll, trend] = await Promise.all([
    loadShiftRollup(supabase, PS_CONFIG),
    loadShiftTrend(supabase, PS_CONFIG, { from: addDaysPHT(today, -29), to: today, regions: 'combined' }),
  ])
  const manHours = roll.agg.authManHours.find((m) => m.region === 'Combined')?.cell.total ?? 0
  const vacancies = roll.agg.vacancies
  const severity = vacancies >= 3 ? 'danger' : vacancies >= 1 ? 'warn' : 'ok'
  return {
    totalPosts: roll.summary.totalPosts,
    distinctStores: roll.summary.distinctStores,
    manHours: Math.round(manHours),
    netRelievers: roll.agg.relieverTotal,
    vacancies,
    dqCount: roll.dq.length,
    spark: trend.map((t) => t.totalPosts),
    severity,
    asOfMs: Date.now(),
  }
}
