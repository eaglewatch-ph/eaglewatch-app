// components/admin/queue-page/tokens.ts
//
// Single source of truth for status pill colors, metric tones, and action
// button presets across the deployment shell. Consumers import named maps;
// no consumer ever hard-codes Tailwind color classes for a status.

export type StatusTone =
  | 'pending'
  | 'acknowledged'
  | 'approved'
  | 'flagged'
  | 'cancelled'
  | 'withdrawn'
  | 'info'
  | 'approved_back_to_duty'
  | 'back_to_duty'
  | 'needs_review'
  | 'deployed'
  | 'borrowed'
  // Augmentation Reports queue (PR5b Task 5b-11) — derived states from
  // lib/augmentation/derived.ts:deriveAugmentationState. Not shared with any
  // other domain, so their own hues.
  | 'active'
  | 'awaiting_closeout'
  | 'completed'
  | 'rejected'
  // SA Payroll Approval queue (sa_payroll_dmcs). `denied` is that domain's own
  // word for a rejected DMC and `draft` for one the SA never submitted — both
  // are real `queue_status` values there, and StatusInlineSelect treats a status
  // and a tone as one vocabulary, so they have to exist here for the queue to
  // offer inline transitions. Kept distinct from flagged/cancelled so the SA
  // payroll sections read in payroll language.
  | 'denied'
  | 'draft'

export const STATUS_PILL_TONES: Record<StatusTone, string> = {
  pending:      'bg-amber-100 text-amber-800',
  acknowledged: 'bg-green-100 text-green-800',
  // Same green as acknowledged — both are "go" states in their respective workflows (GR uses approved, GM uses acknowledged).
  approved:     'bg-green-100 text-green-800',
  flagged:      'bg-red-100 text-red-800',
  cancelled:    'bg-slate-100 text-slate-700',
  // Withdrawn — same neutral tone as cancelled; both are terminal non-action states.
  withdrawn:    'bg-slate-100 text-slate-700',
  info:         'bg-blue-100 text-blue-800',
  approved_back_to_duty: 'bg-blue-100 text-blue-800',
  back_to_duty:          'bg-green-100 text-green-800',
  // Amber — parked, attention-lite. Distinct from flagged (red = applied + discipline).
  needs_review:          'bg-amber-100 text-amber-800',
  // Emerald — the positive "output / done" state. Distinct from acknowledged's
  // plain green so the DEPLOYED output table reads as its own thing.
  deployed:              'bg-emerald-100 text-emerald-800',
  borrowed:              'bg-sky-100 text-sky-800',
  active:                'bg-blue-100 text-blue-800',
  awaiting_closeout:     'bg-red-100 text-red-800',
  completed:             'bg-slate-100 text-slate-700',
  rejected:              'bg-zinc-100 text-zinc-700',
  // Rose, not flagged's red — a denied DMC is terminal, not 'come fix this'.
  denied:                'bg-rose-100 text-rose-800',
  draft:                 'bg-slate-100 text-slate-600',
}

// Dot colour per tone — the small colour dot the workflow pill shows, matching
// the employee-status pill treatment so every pill in the app reads as one
// family. Same semantic hue as the pill background, one step more saturated.
export const STATUS_PILL_DOT_TONES: Record<StatusTone, string> = {
  pending:               'bg-amber-500',
  acknowledged:          'bg-green-500',
  approved:              'bg-green-500',
  flagged:               'bg-red-500',
  cancelled:             'bg-slate-400',
  withdrawn:             'bg-slate-400',
  info:                  'bg-blue-500',
  approved_back_to_duty: 'bg-blue-500',
  back_to_duty:          'bg-green-500',
  needs_review:          'bg-amber-600',
  deployed:              'bg-emerald-500',
  borrowed:              'bg-sky-500',
  active:                'bg-blue-500',
  awaiting_closeout:     'bg-red-500',
  completed:             'bg-slate-400',
  rejected:              'bg-zinc-400',
  denied:                'bg-rose-500',
  draft:                 'bg-slate-400',
}

// Section-header accent: a light tint + a colored left border per tone, applied to
// each status section's header bar. This gives every section a visually DISTINCT
// header even where two sections share a semantic *pill* tone — e.g. on the Guard
// Movement queue, Pending & Needs Review both pill amber, and Acknowledged & Back
// to Duty both pill green; here they get distinct header tints (amber vs orange,
// green vs teal) so the stacked tables are easy to tell apart at a glance. The pill
// colors above are unchanged (they stay semantic). Full literal class strings so
// Tailwind's JIT picks them up.
export const STATUS_SECTION_TONES: Record<StatusTone, string> = {
  pending:               'bg-amber-50 border-l-amber-500',
  needs_review:          'bg-orange-50 border-l-orange-500',   // distinct from pending
  flagged:               'bg-rose-50 border-l-rose-500',
  acknowledged:          'bg-green-50 border-l-green-500',
  approved:              'bg-emerald-50 border-l-emerald-500', // distinct from acknowledged
  approved_back_to_duty: 'bg-blue-50 border-l-blue-500',
  back_to_duty:          'bg-teal-50 border-l-teal-500',       // distinct from acknowledged
  deployed:              'bg-emerald-50 border-l-emerald-600', // OUTPUT group — applied AOs
  borrowed:              'bg-sky-50 border-l-sky-600',
  cancelled:             'bg-slate-50 border-l-slate-400',
  withdrawn:             'bg-zinc-50 border-l-zinc-400',        // distinct from cancelled
  info:                  'bg-sky-50 border-l-sky-500',
  active:                'bg-blue-50 border-l-blue-500',
  awaiting_closeout:     'bg-red-50 border-l-red-500',
  completed:             'bg-slate-50 border-l-slate-400',
  rejected:              'bg-zinc-50 border-l-zinc-400',
  denied:                'bg-rose-50 border-l-rose-500',
  draft:                 'bg-slate-50 border-l-slate-300',
}

export const STATUS_LABELS: Record<StatusTone, string> = {
  pending:      'Pending',
  acknowledged: 'Acknowledged',
  approved:     'Approved',
  flagged:      'Flagged',
  cancelled:    'Cancelled',
  withdrawn:    'Withdrawn',
  info:         'Info',
  approved_back_to_duty: 'Approved — Back to Duty',
  back_to_duty:          'Back to Duty',
  needs_review:          'Needs Review',
  deployed:              'Deployed',
  borrowed:              'Borrowed',
  active:                'Active',
  awaiting_closeout:     'Awaiting Closeout',
  completed:             'Completed',
  rejected:              'Rejected',
  denied:                'Denied',
  draft:                 'Draft',
}

/**
 * Resolve a raw `review_status` string to its display label + pill Tailwind
 * classes — the single source of truth for the movement drawer / view-sheet /
 * mobile-card status pills. Unknown statuses get a humanized label + neutral
 * slate pill rather than silently masquerading as `pending` (the old local
 * maps omitted `deployed`/`borrowed`/etc., so a deployed Assignment Order
 * mislabeled itself "Pending").
 */
export function statusPill(reviewStatus: string): { label: string; cls: string } {
  const tone = reviewStatus as StatusTone
  return {
    label: STATUS_LABELS[tone] ?? reviewStatus.replace(/_/g, ' '),
    cls: STATUS_PILL_TONES[tone] ?? 'bg-slate-100 text-slate-700',
  }
}

export const STATUS_DEFINITIONS: Record<StatusTone, string> = {
  pending:      'Awaiting admin review.',
  acknowledged: 'Reviewed and accepted by admin.',
  approved:     'Approved — will be materialized on the start date.',
  flagged:      'Returned to the submitter for revision.',
  cancelled:    'Rolled back by admin. Terminal state.',
  withdrawn:    'Withdrawn by the filer before acknowledgment. Terminal state.',
  info:         'Audited and approved — override of an initial denial.',
  approved_back_to_duty: 'Return approved; guard stays out until the Assignment Order is filed.',
  back_to_duty:          'Assignment Order filed — guard is back On Duty.',
  needs_review:          'Auto-detected duplicate parked for admin resolution — nothing applied.',
  deployed:              'Applied Assignment Order — the guard is on duty. Counts as a deployment.',
  borrowed:              'On loan to another detachment. Counts as on-duty there (never a deployment); auto-returns on the expected return date.',
  active:                'Approved — the augmentation window is currently in effect.',
  awaiting_closeout:     'Approved and the date range has ended — verify DTR then complete.',
  completed:             'Closed out — the temporary ledger row has been finalized.',
  rejected:              'Rejected or unapproved. Terminal state.',
  denied:                'Rejected by a reviewer — see the reviewer notes. The SA cannot edit it back.',
  draft:                 'Never submitted by the SA (or sent back for correction). Hour totals are only computed on submit.',
}

export type MetricTone = 'neutral' | 'yellow' | 'red' | 'indigo' | 'emerald'

export const METRIC_TONES: Record<MetricTone, string> = {
  neutral: 'bg-white border-gray-200',
  yellow:  'bg-amber-50 border-amber-300',
  red:     'bg-red-50 border-red-300',
  // Additive tints — used by the onboarding/training dashboard to carry the
  // indigo identity + achievement-green. No existing queue page references them.
  indigo:  'bg-indigo-50 border-indigo-200',
  emerald: 'bg-emerald-50 border-emerald-200',
}

export type ActionTone = 'primary' | 'warning' | 'neutral'

export const ACTION_BUTTON_TONES: Record<ActionTone, string> = {
  primary: 'bg-green-600 text-white hover:bg-green-700',
  warning: 'bg-red-500 text-white hover:bg-red-600',
  neutral: 'bg-white text-gray-700 border border-gray-300 hover:bg-gray-50',
}
