import { addDaysPHT } from '@/lib/datetime/pht'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import { createAdminClient } from '@/lib/supabase/admin'

export type VoidedRow = {
  id: string
  blotter: string | null
  voidedAt: string
  reason: string | null
}

/**
 * IAS records voided within the last `days` days.
 * Uses the service-role client so RLS doesn't filter rows.
 */
export async function getRecentlyVoided(
  days = 14,
): Promise<{ count: number; rows: VoidedRow[] }> {
  const since = addDaysPHT(getRequestTodayPHT(), -days)
  const sb = createAdminClient() as any

  const { data, error } = await sb
    .from('ias_records')
    .select('id, blotter_case_no, voided_at, void_reason')
    .gte('voided_at', since + 'T00:00:00+08:00')
    .order('voided_at', { ascending: false })
    // Cap DB rows like getRtbDue; voids over 14 days are few, so heroNum
    // reflects up to 50 (50+ semantics) while the body shows the top 8.
    .range(0, 49)

  if (error || !data) return { count: 0, rows: [] }

  const rawRows = data as {
    id: string
    blotter_case_no: string | null
    voided_at: string
    void_reason: string | null
  }[]

  const rows: VoidedRow[] = rawRows.slice(0, 8).map((r) => ({
    id: r.id,
    blotter: r.blotter_case_no,
    voidedAt: r.voided_at,
    reason: r.void_reason,
  }))

  return { count: rawRows.length, rows }
}
