// app/dashboard/admin/clients/detachments/[id]/idofs/preview.ts — client-safe.
//
// Task 10: the IDOF form's live "after saving: posts vs IDOF" preview. Pure
// function over the site's live posts, its current IDOF ledger, and the
// in-progress form draft (parsed via parse-idof-form.ts's parseIdofForm, so
// the preview can never disagree with what actually gets saved) — reuses
// comparePostsToIdof (lib/post-proposals/compare.ts), the SAME comparison
// the Posts vs IDOF tab / IdofMismatchWidget / the post-proposal approval
// gate all use, so this preview can never disagree with any of them either.
import { comparePostsToIdof, type Comparison } from '@/lib/post-proposals/compare'
import type { LivePost } from '@/lib/post-proposals/types'
import type { IdofEntry } from '@/types/master-lists'

export type Preview = {
  show: boolean
  anchor: string
  now: Comparison
  after: Comparison
  afterAtStart: Comparison | null
  draftIsTemporaryOnly: boolean
}

/**
 * What IdofMatchPreview actually renders — computed by IdofEntryForm from
 * its own form/load state, ahead of (or instead of) calling
 * previewIdofChange:
 *   - 'failed'        — the page's live-posts/IDOF read failed; no draft is
 *                        trustworthy, so this short-circuits before parsing.
 *   - 'no-start-date' — the raw start_date field is empty. parseIdofForm
 *                        would fall back to its `today` argument, which would
 *                        preview a start date the admin hasn't actually
 *                        chosen yet — so this short-circuits computing a
 *                        draft/preview at all.
 *   - 'ready'          — a real Preview, per previewIdofChange's own `show`
 *                        / `draftIsTemporaryOnly` fields.
 */
export type PreviewViewState =
  | { kind: 'failed' }
  | { kind: 'no-start-date' }
  | { kind: 'ready'; preview: Preview }

/**
 * `ledger` = the site's IDOF lines today (as loaded by the page); `draft` =
 * the in-progress form values, parsed into an IdofEntry-shaped row. On edit
 * (`editingId` set) the draft SUBSTITUTES the matching ledger line (by id);
 * on create it's APPENDED. `anchor` is `draft.start_date` when it's a future
 * date (so a future-dated permanent line previews the day it actually takes
 * effect, not today, which would still show the site's current shortfall/
 * overshoot), else `today`.
 */
export function previewIdofChange(input: {
  live: LivePost[]
  ledger: IdofEntry[]
  draft: IdofEntry
  editingId: string | null
  today: string
}): Preview {
  const edited = input.editingId
    ? input.ledger.map((l) => (l.id === input.editingId ? input.draft : l))
    : [...input.ledger, input.draft]
  const original = input.editingId ? (input.ledger.find((l) => l.id === input.editingId) ?? null) : null
  // Touches permanent authorisation if the draft IS permanent, or it WAS
  // (editing a permanent line into a temporary one still changes the
  // permanent comparison — the line disappears from it).
  const touchesPermanent = input.draft.post_type === 'permanent' || original?.post_type === 'permanent'
  const anchor = input.draft.start_date > input.today ? input.draft.start_date : input.today
  return {
    show: touchesPermanent && input.live.some((p) => p.is_active && p.post_type === 'permanent'),
    anchor,
    now: comparePostsToIdof(input.live, input.ledger, input.today),
    after: comparePostsToIdof(input.live, edited, input.today),
    afterAtStart: anchor !== input.today ? comparePostsToIdof(input.live, edited, anchor) : null,
    draftIsTemporaryOnly: !touchesPermanent,
  }
}
