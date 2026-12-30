// lib/post-proposals/types.ts — client-safe, no server imports.
export type Weekday = 'monday'|'tuesday'|'wednesday'|'thursday'|'friday'|'saturday'|'sunday'
export const WEEKDAYS: Weekday[] = ['monday','tuesday','wednesday','thursday','friday','saturday','sunday']
export type ShiftFilter = 'DS' | 'NS' | 'BOTH'
export type PostType = 'permanent' | 'temporary'
export type CommandRole = 'dc' | 'adc' | null
export type ProposalOp = 'create' | 'update' | 'deactivate' | 'reactivate'
export type ProposalStatus = 'draft' | 'submitted' | 'approved' | 'rejected'

/** The live detachment_posts row shape the editor and gate read (page.tsx select list). */
export type LivePost = {
  id: string; post_code: string; post_name: string; display_order: number
  shift_filter: ShiftFilter; command_role: CommandRole; days_active: Weekday[]
  post_type: PostType; is_active: boolean; updated_at: string
  area_id: string | null; area_name?: string | null
  ds_start: string | null; ds_end: string | null; ns_start: string | null; ns_end: string | null
}

/**
 * One proposal item — the full field set; for op='update' every field is
 * *conceptually* the full new value, but the DB CHECK constraint only forces
 * `create` items to populate `post_code` / `post_name` / `shift_filter` /
 * `days_active` / `post_type`. An `update` item is allowed to leave any of
 * those five NULL, which the SQL twin (and `applyItemsToPosts` here) reads as
 * "unchanged — fall back to the live post's value". The TS type below can't
 * express that per-op nullability without losing ergonomics for `create`
 * items, so it claims non-null — code that HYDRATES an `update` item from the
 * database must be prepared for real nulls on those five fields despite what
 * the type says.
 *
 * ROUND-TRIP INVARIANT — `command_role` / `ds_start` / `ds_end` / `ns_start`
 * / `ns_end` are the mirror-image case: the SQL applies these five FIELDS
 * UNCONDITIONALLY (no COALESCE) for `update` items, precisely so a proposal
 * can *clear* a command role or a per-post duty-window override. That means
 * any code that BUILDS an `op:'update'` item must seed these five fields from
 * the live post it targets (not leave them `null`/`undefined` by default), or
 * approval will silently blank them out. This is a real trap: it is the exact
 * opposite behavior from the five COALESCE'd fields above. Enforcing this at
 * item-construction time is a later task's job — this comment only documents
 * the invariant so it isn't rediscovered the hard way.
 *
 * A `reactivate` item brings a deactivated post back on its own row. Like a
 * `create` item it must carry the five fields; its area and hours apply as
 * they are, its `command_role` is always null (CHECK), and its `post_code` is
 * never written (the post keeps its own).
 */
export type ProposalItem = {
  id?: string                 // undefined until saved
  clientKey: string           // stable React key + paste-preview handle
  op: ProposalOp
  post_id: string | null
  expected_updated_at: string | null
  sort_order: number
  post_code: string; post_name: string
  shift_filter: ShiftFilter; command_role: CommandRole
  days_active: Weekday[]; post_type: PostType
  area_id: string | null; area_name: string | null
  ds_start: string | null; ds_end: string | null; ns_start: string | null; ns_end: string | null
  note: string | null
}

export type Proposal = {
  id: string; detachment_id: string | null; template_name: string | null
  status: ProposalStatus; proposed_by: string; submitted_at: string | null
  reviewed_by: string | null; reviewed_at: string | null; reject_reason: string | null
  idof_entry_id: string | null; applied_at: string | null; enable_dar: boolean
  created_at: string; updated_at: string
  items: ProposalItem[]
}

/** Per-(shift, weekday) headcount cell. */
export type Cell = { shift: 'DS' | 'NS'; dow: Weekday }
export type CellCounts = { permanent: number; temporary: number }
