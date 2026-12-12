import { enrichUnifiedRows, UNIFIED_SELECT_COLS, type EnrichedRow } from './enrich-unified'

export interface BellData {
  unreadCount: number
  recent: EnrichedRow[]
}

// The layout bell's data: one counts RPC (a single v_notification_center
// scan computing all four tab/badge counts) + the recent-20 unread list.
// Shared by the RSC loader and the targeted-refresh server action so the
// badge formula can't drift between the two.
export async function readBellData(supabase: any): Promise<BellData> {
  const [{ data: countsData, error: countsError }, { data: recentRaw, error: recentError }] = await Promise.all([
    supabase.rpc('notification_center_counts'),
    supabase
      .from('v_notification_center')
      .select(UNIFIED_SELECT_COLS)
      .eq('read_by_me', false)
      .eq('pending', true)
      .eq('archived', false)
      .order('created_at', { ascending: false })
      .limit(20),
  ])
  // Fail-safe stays: a failed read still means 0 unread / an empty list, but it is logged (h19).
  if (countsError) console.error('[bell-data] counts read failed', { error: countsError })
  if (recentError) console.error('[bell-data] recent read failed', { error: recentError })
  const counts = (Array.isArray(countsData) ? countsData[0] : countsData) ?? {}
  const recent = await enrichUnifiedRows(supabase, recentRaw ?? [], true)
  return { unreadCount: Number(counts.unread_count ?? 0), recent }
}
