import 'server-only'
import type { SupabaseClient } from '@supabase/supabase-js'
import { DETACHMENT_ACTIVE_STATUSES } from '@/lib/detachment-statuses'
import { ddoCoversToday } from '@/lib/ddo/format'
import { todayPHT } from '@/lib/datetime/pht'
import { selectInChunks } from '@/lib/supabase/chunked-in'
import type { DdoPrintRec } from '@/lib/ddo/print-groups'
import { isUuid } from '@/lib/uuid'

/** Columns recsToDdoPrintGroups needs (matches the HTML combined-print select). */
export const DDO_PDF_SELECT =
  'id, detachment_id, ddo_no, issued_date, period_start, period_end, period_label, shift_hours, snapshot, voided_at, detachments(name)'

/** Load DDO records by id (order resolved by the caller via recsToDdoPrintGroups). */
export async function loadDdoRecsByIds(supabase: SupabaseClient, ids: string[]): Promise<DdoPrintRec[]> {
  if (ids.length === 0) return []
  const { data } = await (supabase as any).from('detachment_ddos').select(DDO_PDF_SELECT).in('id', ids)
  return (data ?? []) as DdoPrintRec[]
}

export type ClientBundle = { recs: DdoPrintRec[]; orderedIds: string[]; clientName: string }

/**
 * Resolve a `?client=` value (uuid → client_id, else exact name) to the set of
 * **current** DDOs (non-voided, covering today, newest-per-detachment) across
 * that client's active detachments — the per-client bundle.
 */
export async function loadCurrentDdoRecsForClient(supabase: SupabaseClient, clientRef: string): Promise<ClientBundle> {
  const clientRefIsUuid = isUuid(clientRef)

  const clientQ = (supabase as any).from('clients').select('id, name')
  const { data: client } = clientRefIsUuid
    ? await clientQ.eq('id', clientRef).maybeSingle()
    : await clientQ.eq('name', clientRef).maybeSingle()
  if (!client) return { recs: [], orderedIds: [], clientName: clientRefIsUuid ? '' : clientRef }

  const { data: dets } = await (supabase as any)
    .from('detachments')
    .select('id')
    .eq('client_id', client.id)
    .in('status', [...DETACHMENT_ACTIVE_STATUSES])
  const detIds = ((dets ?? []) as { id: string }[]).map((d) => d.id)
  if (detIds.length === 0) return { recs: [], orderedIds: [], clientName: client.name ?? '' }

  // A large client (e.g. McDonald's ~500 active detachments) blows past the
  // .in() URL-length limit, so chunk the id list (CLAUDE.md hard rule).
  const rows = await selectInChunks<DdoPrintRec & { detachment_id: string; period_start: string; period_end: string }>(
    detIds,
    (chunk) => (supabase as any)
      .from('detachment_ddos')
      .select(DDO_PDF_SELECT)
      .in('detachment_id', chunk)
      .is('voided_at', null),
  )

  const today = todayPHT()
  // Match the command-center's "current" definition (lib/ddo/dashboard.ts
  // buildDdoDashboardRows): the covering-today DDO with the latest issued_date,
  // one per detachment. Chunks resolve in parallel, so sort the merged set
  // before the newest-first dedup (inter-chunk order isn't guaranteed).
  const sorted = [...rows].sort((a, b) =>
    a.issued_date < b.issued_date ? 1 : a.issued_date > b.issued_date ? -1 : 0,
  )
  const seen = new Set<string>()
  const current: DdoPrintRec[] = []
  for (const r of sorted) {
    if (seen.has(r.detachment_id)) continue
    if (!ddoCoversToday(r.period_start, r.period_end, today)) continue
    seen.add(r.detachment_id)
    current.push(r)
  }
  return { recs: current, orderedIds: current.map((r) => r.id), clientName: client.name ?? '' }
}
