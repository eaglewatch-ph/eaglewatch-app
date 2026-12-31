// The guard order's hours per day for a shift, set against a saved shift window, by the drift list's own rules (duty-utils:
// permanent IDOF rows effective today, cancellations netted; a window past midnight wraps). Shared by the SA shift-change
// notice and the Shift-time changes page.
import { fmtHrs, hoursBetween, idofRatesForShift, isDutyIdofDrift } from '@/app/dashboard/admin/master-lists/stores/duty-utils'
import { selectAllInChunks } from '@/lib/supabase/chunked-in'
import type { IdofEntry } from '@/types/master-lists'

export type OrderShift = 'ds' | 'ns'

const COLUMNS =
  'id, detachment_id, post_type, request_type, start_date, end_date, hours_per_day, ' +
  'sun_ds_count, mon_ds_count, tue_ds_count, wed_ds_count, thu_ds_count, fri_ds_count, sat_ds_count, ' +
  'sun_ns_count, mon_ns_count, tue_ns_count, wed_ns_count, thu_ns_count, fri_ns_count, sat_ns_count'

export type ShiftHours = {
  shift: OrderShift
  /** Length of the saved window; null when there is no full window (cleared, or one time missing). */
  hours: number | null
  /** Distinct hours per day the order has for this shift today; [] = no order; null = the order could not be read. */
  rates: number[] | null
  /** True only when both sides are known and the drift rule says they disagree. */
  differs: boolean
}

/** "12 h", "8 h and 12 h". */
export const fmtOrderRates = (rates: number[]): string => rates.map((r) => `${fmtHrs(r)} h`).join(' and ')

/** One batched read of the permanent IDOF rows valid today, by detachment. Never throws: null = the read failed. */
export async function readOrderRows(
  supabase: unknown, detachmentIds: string[], today: string,
): Promise<Map<string, IdofEntry[]> | null> {
  try {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const db = supabase as any
    const rows = await selectAllInChunks<IdofEntry>(detachmentIds, (chunk) =>
      db.from('idof_entries').select(COLUMNS)
        .in('detachment_id', chunk)
        .eq('post_type', 'permanent')
        .lte('start_date', today)
        .or(`end_date.is.null,end_date.gte.${today}`),
    )
    const byDetachment = new Map<string, IdofEntry[]>()
    for (const row of rows) {
      const list = byDetachment.get(row.detachment_id)
      if (list) list.push(row); else byDetachment.set(row.detachment_id, [row])
    }
    return byDetachment
  } catch (error) {
    console.error('[order-hours] order read failed', { error })
    return null
  }
}

/** One shift's saved window against that detachment's order rows (`null` rows = the read failed). */
export function shiftHours(
  rows: IdofEntry[] | null, shift: OrderShift, start: string | null, end: string | null, today: string,
): ShiftHours {
  const hours = start && end ? hoursBetween(start, end) : null
  const rates = rows === null ? null : idofRatesForShift(rows, shift, today)
  const differs = hours !== null && rates !== null && isDutyIdofDrift('explicit', hours, rates)
  return { shift, hours, rates, differs }
}
