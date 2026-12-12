// lib/idof/history-query.ts
import 'server-only'
import { createAdminClient } from '@/lib/supabase/admin'
import { mapEntryToHistoryRow, type IdofEntryLike, type IdofHistoryRow } from './history-row'
import { applyWaitingOnAccounting, type HistoryFilters } from './history-filters'
import { IDOF_INFORMED_BY_EMBED } from './informed-by'

const SELECT =
  `*, detachment:detachments!inner(id,name,client_id,clients(id,name)), ${IDOF_INFORMED_BY_EMBED}`

export type HistoryQueryResult = { rows: IdofHistoryRow[]; count: number }

/** Every History Log filter as a PostgREST condition. `today` is the PHT calendar date (caller-supplied,
 *  so a page render and its sections agree); `searchDetIds` are the detachments whose name matched `q`. */
export function applyHistoryFilters<Q extends Record<string, any>>(
  query: Q,
  filters: HistoryFilters,
  today: string,
  searchDetIds: string[] = [],
): Q {
  let q: any = query
  if (filters.year != null) {
    q = q.gte('start_date', `${filters.year}-01-01`).lte('start_date', `${filters.year}-12-31`)
  }
  if (filters.clientId) q = q.eq('detachments.client_id', filters.clientId)
  if (filters.detachmentId) q = q.eq('detachment_id', filters.detachmentId)
  if (filters.requestType) q = q.eq('request_type', filters.requestType)
  if (filters.postType) q = q.eq('post_type', filters.postType)
  if (filters.source === 'app') q = q.is('import_source', null)
  if (filters.source === 'sheet') q = q.not('import_source', 'is', null)
  if (filters.flagged) q = q.not('flag_missing_data_reason', 'is', null)
  if (filters.missingPaperTrail) {
    q = q.or('reported_by.is.null,received_by.is.null,accounting_confirmed_at.is.null')
  }
  if (filters.waitingOnAccounting) {
    q = applyWaitingOnAccounting(q, today)
  }
  if (filters.q) {
    const ors = [`remarks.ilike.%${filters.q}%`, `idof_number.ilike.%${filters.q}%`]
    if (searchDetIds.length) ors.push(`detachment_id.in.(${searchDetIds.join(',')})`)
    q = q.or(ors.join(','))
  }
  return q
}

export async function loadIdofHistory(
  filters: HistoryFilters,
  page: number,
  pageSize: number,
  today: string,
): Promise<HistoryQueryResult> {
  const admin = createAdminClient()
  const offset = (page - 1) * pageSize

  let searchDetIds: string[] = []
  if (filters.q) {
    const { data: dets, error: detError } = await (admin as any)
      .from('detachments')
      .select('id')
      .ilike('name', `%${filters.q}%`)
      .order('name')
      .limit(50)
    // A failed name search must not read as "no matches" (hard rule h19).
    if (detError) throw new Error(`loadIdofHistory: detachment search: ${detError.message}`)
    searchDetIds = (dets ?? []).map((d: { id: string }) => d.id)
  }

  let query = (admin as any)
    .from('idof_entries')
    .select(SELECT, { count: 'exact' })
    .order('start_date', { ascending: false })
    .order('created_at', { ascending: false })
    // Unique last key: paging with `.range` needs a total order (hard rule h17).
    .order('id', { ascending: false })

  query = applyHistoryFilters(query, filters, today, searchDetIds)

  query = query.range(offset, offset + pageSize - 1)

  const { data, count, error } = await query
  if (error) throw new Error(`loadIdofHistory: ${error.message}`)
  const rows = ((data ?? []) as IdofEntryLike[]).map(mapEntryToHistoryRow)
  return { rows, count: count ?? 0 }
}
