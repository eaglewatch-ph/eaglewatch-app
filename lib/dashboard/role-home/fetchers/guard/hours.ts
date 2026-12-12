import { getRequestTodayPHT } from '@/lib/datetime/request-now'

export type DtrRow = { work_date: string; status: string | null; hours_rendered: number | null }
export type HoursSummary = { totalHours: number; daysWorked: number; daysOff: number }

/** Pure: roll DTR rows for one guard into period totals. */
export function summarizeGuardHours(rows: DtrRow[]): HoursSummary {
  let totalHours = 0, daysWorked = 0, daysOff = 0
  for (const r of rows) {
    if (r.status === 'day_off') { daysOff++; continue }
    const h = Number(r.hours_rendered) || 0
    if (h > 0) { totalHours += h; daysWorked++ }
  }
  return { totalHours, daysWorked, daysOff }
}

export type HoursThisPeriod = HoursSummary & {
  periodStart: string | null
  periodEnd: string | null
  absentDays: number
  /** Soonest payroll_release_date >= today for the guard's batch (YYYY-MM-DD), or null. */
  nextPayday: string | null
}

/** Reader: hours + days worked/off for the guard's CURRENT payroll period.
 *  Resolves period via the guard's detachment batch_id (invariant #14). */
export async function getGuardHoursThisPeriod(
  supabase: unknown,
  employeeId: string,
): Promise<HoursThisPeriod> {
  const empty: HoursThisPeriod = { totalHours: 0, daysWorked: 0, daysOff: 0, periodStart: null, periodEnd: null, absentDays: 0, nextPayday: null }
  const today = getRequestTodayPHT()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const sb = supabase as any
  const { data: emp } = await sb.from('employees').select('detachment_id').eq('id', employeeId).maybeSingle()
  const detId = emp?.detachment_id as string | null
  if (!detId) return empty
  const { data: det } = await sb.from('detachments').select('batch_id').eq('id', detId).maybeSingle()
  const batchId = det?.batch_id as string | null
  if (!batchId) return empty
  const [{ data: period }, { data: next, error: nextErr }] = await Promise.all([
    sb.from('payroll_periods')
      .select('start_date, end_date').eq('batch_id', batchId)
      .lte('start_date', today).gte('end_date', today).maybeSingle(),
    sb.from('payroll_periods')
      .select('payroll_release_date').eq('batch_id', batchId)
      .gte('payroll_release_date', today)
      .order('payroll_release_date', { ascending: true }).limit(1).maybeSingle(),
  ])
  if (nextErr) console.error('[guard-hours] next payday read failed')
  const nextPayday = (next?.payroll_release_date as string | null | undefined) ?? null
  // A guard between cut-offs has no current period but still has a payday coming.
  if (!period) return { ...empty, nextPayday }
  const { data: rows } = await sb.from('dtr_entries')
    .select('work_date, status, hours_rendered')
    .eq('guard_id', employeeId)
    .gte('work_date', period.start_date).lte('work_date', period.end_date)
    .limit(200)
  const dtr = (rows ?? []) as DtrRow[]
  const summary = summarizeGuardHours(dtr)
  const absentDays = dtr.filter((r) => r.status === 'absent').length
  return { ...summary, periodStart: period.start_date, periodEnd: period.end_date, absentDays, nextPayday }
}
