import 'server-only'
import type { SupabaseClient } from '@supabase/supabase-js'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { DETACHMENT_ACTIVE_STATUSES } from '@/lib/detachment-statuses'
import type { ParentCandidate } from '@/lib/detachments/parent-matcher'
import { suggestedSubIds, type GroupingDismissalRow } from '@/lib/detachments/grouping-suggestions'

export type SubCandidate = {
  id: string; name: string; city: string | null; status: string
  /** The grouping matcher also suggests this one (lib/detachments/parent-matcher); only ever `true`. */
  suggested?: boolean
}

/**
 * Detachments the main's checklist may offer: the DB trigger (trg_detachments_pool_integrity) accepts only same
 * company + area, one level, not the main office — so offer exactly that, plus live statuses and not this one.
 * A detachment that already has subs is a main itself and can't become a sub (POOL_COPY.hasSubs).
 */
export async function loadSubCandidates(
  supabase: SupabaseClient,
  opts: {
    mainId: string; clientId: string | null; area: string | null
    /** With a main, rows the matcher pairs with it are tagged `suggested` and sorted first. `today` is the server's
     *  request day (getRequestTodayPHT) - never read a clock here; it also drops expired detachments. */
    main?: ParentCandidate | null; today: string
  },
): Promise<{ rows: SubCandidate[]; failed: boolean }> {
  const { mainId, clientId, area } = opts
  if (!clientId || !area) return { rows: [], failed: false }
  try {
    const [rows, parents] = await Promise.all([
      fetchAllRows<SubCandidate & ParentCandidate>(() =>
        supabase.from('detachments')
          .select('id, name, city, status, client_id, area, end_date, parent_detachment_id, is_main_office')
          .eq('client_id', clientId).eq('area', area).is('parent_detachment_id', null)
          .eq('is_main_office', false).in('status', [...DETACHMENT_ACTIVE_STATUSES]).neq('id', mainId)
          // An expired (end-dated in the past) detachment is not a live pool main.
          .or(`end_date.is.null,end_date.gte.${opts.today}`)
          .order('name')),
      fetchAllRows<{ id: string; parent_detachment_id: string }>(() =>
        supabase.from('detachments').select('id, parent_detachment_id')
          .eq('client_id', clientId).not('parent_detachment_id', 'is', null)),
    ])
    const mains = new Set(parents.map((p) => p.parent_detachment_id))
    const free = rows.filter((r) => !mains.has(r.id))
    let tagged = new Set<string>()
    if (opts.main) {
      try {
        // Small read (this main's dismissals only). Failure drops the tags, never the list.
        const dismissals = await fetchAllRows<GroupingDismissalRow>(
          () => supabase.from('detachment_grouping_dismissals')
            .select('main_id, sub_id, main_name, sub_name, note, dismissed_at').eq('main_id', mainId),
          1000, { tiebreak: ['main_id', 'sub_id'] })
        tagged = suggestedSubIds(opts.main, free, dismissals, opts.today)
      } catch (e) {
        console.error('[sub-candidates] suggestion tags skipped', { mainId, error: e })
      }
    }
    const out: SubCandidate[] = free.map((r) => ({
      id: r.id, name: r.name, city: r.city, status: r.status, ...(tagged.has(r.id) ? { suggested: true } : {}),
    }))
    if (tagged.size > 0) out.sort((x, y) => Number(!!y.suggested) - Number(!!x.suggested) || x.name.localeCompare(y.name))
    return { rows: out, failed: false }
  } catch (e) {
    console.error('[sub-candidates] load failed', { mainId, error: e })
    return { rows: [], failed: true }
  }
}
