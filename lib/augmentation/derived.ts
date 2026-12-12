// lib/augmentation/derived.ts
type StateInput = { review_status: string; end_date: string | null; completed_at: string | null }
/** "Awaiting closeout" is derived, not a stored status: approved AND range ended AND not completed. */
export function isAwaitingCloseout(r: StateInput, today: string): boolean {
  return r.review_status === 'approved' && !r.completed_at && r.end_date != null && r.end_date < today
}
export type AugmentationShellState =
  | 'pending' | 'active' | 'awaiting_closeout' | 'completed' | 'rejected'
export function deriveAugmentationState(r: StateInput, today: string): AugmentationShellState {
  if (r.review_status === 'completed') return 'completed'
  if (r.review_status === 'rejected') return 'rejected'
  if (r.review_status === 'pending') return 'pending'
  // approved:
  return isAwaitingCloseout(r, today) ? 'awaiting_closeout' : 'active'
}
