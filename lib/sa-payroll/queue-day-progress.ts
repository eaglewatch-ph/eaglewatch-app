import { eachDayPHT } from '@/lib/datetime/pht'

export type DayProgress = { mine: number; total: number }

/** Pending rows only. `ticked` maps a DMC id to the work dates the viewer ticked; null = the read failed (unknown for every row).
 *  `mine` counts DISTINCT ticked dates inside the DMC's period, so it can never exceed `total`. */
export function dayProgressForRows(
  rows: { id: string; queue_status: string; period_start: string | null; period_end: string | null }[],
  ticked: Map<string, string[]> | null,
): Map<string, DayProgress | null> {
  const out = new Map<string, DayProgress | null>()
  for (const r of rows) {
    if (r.queue_status !== 'pending') continue
    if (!ticked || !r.period_start || !r.period_end) { out.set(r.id, null); continue }
    // eachDayPHT throws on an absurd span and returns [] on garbage: either way the denominator is unknown, never "n/0".
    let days: string[] = []
    try { days = eachDayPHT(r.period_start, r.period_end) } catch { days = [] }
    if (days.length === 0) { out.set(r.id, null); continue }
    const inPeriod = new Set(days)
    const mine = new Set((ticked.get(r.id) ?? []).filter((d) => inPeriod.has(d))).size
    out.set(r.id, { mine, total: days.length })
  }
  return out
}
