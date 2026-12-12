import { createClient } from '@/lib/supabase/server'
import { addDaysPHT, phtDayBoundsUtc } from '@/lib/datetime/pht'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'

export type RecentIncident = { id: string; ref: string; type: string; date: string }

const chunk = <T,>(a: T[], n = 50): T[][] =>
  Array.from({ length: Math.ceil(a.length / n) }, (_, i) => a.slice(i * n, i * n + n))

/** Recent guard UIRs (incident reports) at the supervisor's detachments, last `days`. */
export async function getRecentIncidentsForDetachments(detIds: string[], days = 7, limit = 5): Promise<RecentIncident[]> {
  if (detIds.length === 0) return []
  const supabase = await createClient()
  const since = phtDayBoundsUtc(addDaysPHT(getRequestTodayPHT(), -days)).gteUtc
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const rows: any[] = []
  for (const ids of chunk(detIds)) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data } = await (supabase as any)
      .from('guard_uirs').select('id, uir_ref, incident_type, created_at')
      .in('detachment_id', ids).gte('created_at', since)
      .is('deleted_at', null)
      .order('created_at', { ascending: false }).limit(limit)
    for (const r of (data ?? [])) rows.push(r)
  }
  rows.sort((a, b) => (a.created_at < b.created_at ? 1 : -1))
  return rows.slice(0, limit).map((r) => ({
    id: r.id, ref: r.uir_ref ?? 'UIR', type: r.incident_type ?? 'Incident', date: r.created_at,
  }))
}
