// lib/post-proposals/fields.ts — client-safe, pure. The single shared
// definition of "the full editable field set of a post" — used by the
// admin editor's reducer (components/post-proposals/editor-state.ts),
// draftToMatchIdof (lib/post-proposals/match.ts), and anything else that
// needs to build an op:'update'/'deactivate' ProposalItem from a LivePost.
//
// THE CRITICAL RULE: when a live post is turned into an `op:'update'`
// ProposalItem, that item must carry the FULL field set, not just the
// changed field, plus `expected_updated_at = live.updated_at`. The live RPC
// assigns command_role/ds_start/ds_end/ns_start/ns_end UNCONDITIONALLY for
// an update item (so a proposal can deliberately clear them) — if a caller
// built an update item without seeding those five (plus the five COALESCE'd
// fields, for consistency and exact preview math) from the live post it
// targets, approval would silently blank them on the real post. Every code
// path that produces an `op:'update'` item must go through
// `liveFieldSnapshot` (or merge onto its own already-full snapshot) so the
// full set is always present.
import type { LivePost, ProposalItem } from './types'

/** The fields a grid cell can patch — everything on ProposalItem except the
 *  identity/bookkeeping columns (clientKey, op, post_id, expected_updated_at,
 *  sort_order, id), which only the reducer itself ever sets. */
export type EditableProposalFields = Pick<
  ProposalItem,
  | 'post_code' | 'post_name' | 'shift_filter' | 'command_role' | 'days_active' | 'post_type'
  | 'ds_start' | 'ds_end' | 'ns_start' | 'ns_end' | 'area_id' | 'area_name' | 'note'
>

export const EDITABLE_KEYS = [
  'post_code', 'post_name', 'shift_filter', 'command_role', 'days_active', 'post_type',
  'ds_start', 'ds_end', 'ns_start', 'ns_end', 'area_id', 'area_name', 'note',
] as const satisfies readonly (keyof EditableProposalFields)[]

/** The full editable field set as it stands on the live table right now. */
export function liveFieldSnapshot(live: LivePost): EditableProposalFields {
  return {
    post_code: live.post_code, post_name: live.post_name, shift_filter: live.shift_filter,
    command_role: live.command_role, days_active: live.days_active, post_type: live.post_type,
    ds_start: live.ds_start, ds_end: live.ds_end, ns_start: live.ns_start, ns_end: live.ns_end,
    area_id: live.area_id, area_name: live.area_name ?? null, note: null,
  }
}
