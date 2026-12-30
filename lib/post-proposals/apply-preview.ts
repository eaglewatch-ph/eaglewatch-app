// TS twin of the SQL post_proposal_after_table(). Keep the two in step.
import type { LivePost, ProposalItem } from './types'

export type AfterPost = LivePost & { fromItem: ProposalItem | null }

export function applyItemsToPosts(live: LivePost[], items: ProposalItem[]): AfterPost[] {
  const byPost = new Map(items.filter(i => i.post_id).map(i => [i.post_id as string, i]))
  const out: AfterPost[] = live.filter(p => p.is_active).map(p => {
    const i = byPost.get(p.id)
    if (!i) return { ...p, fromItem: null }
    if (i.op === 'deactivate') return { ...p, is_active: false, fromItem: i }
    return {
      ...p, fromItem: i,
      // Deviation #1: the DB CHECK constraint only forces `create` items to
      // populate post_code/post_name/shift_filter/days_active/post_type — an
      // `update` item is allowed to leave any of these five NULL, meaning
      // "unchanged". The SQL twin COALESCEs to the live post's value for
      // exactly these fields; mirror that here rather than assigning
      // unconditionally (assigning would silently null out a live post's
      // permanent/DS status whenever an update item omits it).
      post_code: i.post_code ?? p.post_code,
      post_name: i.post_name ?? p.post_name,
      shift_filter: i.shift_filter ?? p.shift_filter,
      days_active: i.days_active ?? p.days_active,
      post_type: i.post_type ?? p.post_type,
      area_id: i.area_id, area_name: i.area_name ?? p.area_name ?? null,
      // Mirror-image asymmetry (deliberate, do NOT add a fallback here): the
      // SQL assigns command_role/ds_start/ds_end/ns_start/ns_end
      // UNCONDITIONALLY for an update item, so a proposal can *clear* a
      // command role or a per-post duty-window override. A null on any of
      // these five means "clear it", not "unchanged".
      command_role: i.command_role,
      ds_start: i.ds_start, ds_end: i.ds_end, ns_start: i.ns_start, ns_end: i.ns_end,
    }
  })
  // A post coming back: its own row and code, the item's fields. Only an inactive one, as in the SQL (an active one is mapped above).
  const liveById = new Map(live.map(p => [p.id, p]))
  for (const i of items) {
    const p = i.op === 'reactivate' && i.post_id ? liveById.get(i.post_id) : undefined
    if (!p || p.is_active) continue
    out.push({
      ...p, fromItem: i, is_active: true,
      post_name: i.post_name, shift_filter: i.shift_filter, days_active: i.days_active, post_type: i.post_type,
      // No id and no name is "(no area)", which the SQL writes as such; only an item naming an area falls back.
      command_role: null, area_id: i.area_id, area_name: i.area_id === null ? i.area_name : i.area_name ?? p.area_name ?? null,
      ds_start: i.ds_start, ds_end: i.ds_end, ns_start: i.ns_start, ns_end: i.ns_end,
    })
  }
  for (const i of items) {
    if (i.op !== 'create') continue
    out.push({
      id: `new:${i.clientKey}`, post_code: i.post_code, post_name: i.post_name, display_order: 0,
      shift_filter: i.shift_filter, command_role: i.command_role, days_active: i.days_active,
      post_type: i.post_type, is_active: true, updated_at: '', area_id: i.area_id, area_name: i.area_name,
      ds_start: i.ds_start, ds_end: i.ds_end, ns_start: i.ns_start, ns_end: i.ns_end, fromItem: i,
    })
  }
  return out
}

/** Per-cell permanent/temporary counts — same rule as lib/dar/count-active-pool.ts. */
export function countCell(posts: Pick<LivePost, 'is_active'|'post_type'|'shift_filter'|'days_active'>[], shift: 'DS'|'NS', dow: string) {
  let permanent = 0, temporary = 0
  for (const p of posts) {
    if (!p.is_active) continue
    if (!(p.days_active ?? []).includes(dow as never)) continue
    if (!(p.shift_filter === 'BOTH' || p.shift_filter === shift)) continue
    if (p.post_type === 'permanent') permanent++; else temporary++
  }
  return { permanent, temporary }
}
