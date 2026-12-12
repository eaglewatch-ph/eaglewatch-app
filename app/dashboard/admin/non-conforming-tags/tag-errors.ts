import { failureMessage } from '@/lib/option-lists/failure'

// Plain module on purpose (a 'use server' file may export only async functions) — same style as label-errors.ts.
// The tag actions never show the database's own text: a known code gets copy a person can act on, everything
// else gets one generic line and the raw error goes to the server log.

export const TAG_SAVE_FAILED = 'Couldn’t save the tag — try again.'
export const TAG_LABEL_GONE = 'That label no longer exists — reload the page.'
export const TAG_EMPLOYEE_GONE = 'That employee no longer exists — reload the page.'
export const TAG_NOT_FOUND = 'Tag not found'
/** The one-open-Pending-Resignation-tag-per-guard index (#2607): a resignation letter may have added it already. */
export const TAG_ALREADY_PENDING_RESIGNATION = 'That guard is already labelled Pending Resignation.'
/** The automatic Pending Resignation tag follows its letter (#2607): reopening it by hand is refused for good, so "try again" would be a lie. */
export const TAG_FOLLOWS_LETTER = 'This tag follows the resignation letter; file the letter again instead.'
/** Label merge into Pending Resignation when a guard already has both labels. */
export const MERGE_BOTH_LABELS = 'A guard already has both labels. Resolve one of the two tags first, then merge.'

/**
 * Maps a Postgres/PostgREST error on non_conforming_tags to copy a person can act on. 23503 is matched to the
 * column by the constraint name in the message (…_label_id_fkey / …_employee_id_fkey); the label FK has no
 * ON DELETE rule, so a label deleted while the form was open fails exactly here. PGRST116 is what `.single()`
 * returns for no row. The only unique index is one open Pending Resignation tag per guard (23505).
 */
export function tagWriteError(error: { code?: string; message?: string }): string {
  const message = error.message ?? ''
  if (error.code === '23503' && message.includes('label_id')) return TAG_LABEL_GONE
  if (error.code === '23503' && message.includes('employee_id')) return TAG_EMPLOYEE_GONE
  if (error.code === 'PGRST116') return TAG_NOT_FOUND
  if (error.code === '23505') return TAG_ALREADY_PENDING_RESIGNATION
  if (error.code === '42501' && message === 'nct_reopen_forbidden') return TAG_FOLLOWS_LETTER
  console.error('[nct-tags] write failed', { code: error.code })
  return TAG_SAVE_FAILED
}

/**
 * The outer catch of an action: a gate denial (requireAdmin throws `Forbidden: admin role required`) passes
 * through; anything else is the generic copy with the raw error logged. NEXT_REDIRECT is rethrown (lib/option-lists/failure).
 */
export function actionFailure(e: unknown, what: string, generic: string): string {
  return failureMessage(e, what, generic, '[nct-tags] action failed')
}
