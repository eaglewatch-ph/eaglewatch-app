// lib/detachment-posts/validate-fields.ts
//
// Pure validation shared by the Add-post forms (PoolEditor.tsx,
// ManageAreasDrawer.tsx), createDetachmentPost (actions.ts) AND
// validateProposal (lib/post-proposals/validate.ts) — the same rule must
// hold client-side (disable Save), server-side (a server action is directly
// POSTable, so the UI check alone is not a gate) and proposal-side (approving
// a post proposal writes to the same detachment_posts row through a
// different door). Moved here (out of the [id]/posts route directory) so
// lib/post-proposals/validate.ts — a shared lib module — doesn't have to
// reach into an app/ route segment to reuse it.
//
// The rule: a TEMPORARY post must have every scheduling field explicit —
// shift, at least one active day, and the hours window for whichever
// shift(s) it covers. Before this, the Add form sent only post_code +
// post_name and createDetachmentPost silently persisted
// post_type='permanent', shift_filter='BOTH', all 7 days, no hours — so an
// admin adding a TEMPORARY augmentation post actually created a permanent
// 7-day BOTH-shift post. That overshoots the posts-vs-IDOF gate
// (lib/dar/submit-core.ts) and blocks DAR submission until someone notices
// and edits the row by hand. The same gap existed on the proposal-approval
// path: a proposal item could create/update a post INTO temporary with both
// hour fields null (nothing enforced it), and the approve RPC
// (apply_post_proposal) writes exactly what the item carries with no
// server-side default.
//
// PERMANENT posts keep sensible defaults (BOTH / all days / inherited
// hours) — no explicit-field requirement.

export type ShiftFilterOrUnset = 'DS' | 'NS' | 'BOTH' | '';
export type PostTypeValue = 'permanent' | 'temporary';

export type PostFieldsForValidation = {
  post_type: PostTypeValue;
  shift_filter: ShiftFilterOrUnset | null | undefined;
  days_active: string[] | null | undefined;
  ds_start?: string | null;
  ds_end?: string | null;
  ns_start?: string | null;
  ns_end?: string | null;
};

export type ValidationResult = { ok: true } | { ok: false; error: string };

/**
 * Validates the explicit-fields rule for a temporary post. Always `{ ok:
 * true }` for a permanent post — permanent keeps its sensible defaults.
 *
 * Deliberately treats `undefined` / `null` / `''` the same as "not chosen" —
 * a direct POST to createDetachmentPost isn't type-checked at runtime, so a
 * caller bypassing the UI can send exactly those.
 */
export function validateTemporaryPostFields(input: PostFieldsForValidation): ValidationResult {
  if (input.post_type !== 'temporary') return { ok: true };

  if (!input.shift_filter) {
    return { ok: false, error: 'Temporary posts need a shift selected (DS, NS or BOTH) — there is no default.' };
  }
  if (!input.days_active || input.days_active.length === 0) {
    return { ok: false, error: 'Temporary posts need at least one active day selected.' };
  }

  const needsDs = input.shift_filter === 'DS' || input.shift_filter === 'BOTH';
  const needsNs = input.shift_filter === 'NS' || input.shift_filter === 'BOTH';

  if (needsDs && (!input.ds_start || !input.ds_end)) {
    return { ok: false, error: 'Temporary posts on DS need a day-shift start and end time.' };
  }
  if (needsNs && (!input.ns_start || !input.ns_end)) {
    return { ok: false, error: 'Temporary posts on NS need a night-shift start and end time.' };
  }

  return { ok: true };
}
