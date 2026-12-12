// lib/deviation/recalc-validation.ts
//
// Pure input validation for the recalcDeviations server action
// (app/dashboard/admin/manhour/manpower-deviation/duty-gaps-actions.ts).
//
// Split out so it can be unit-tested without mocking Supabase / next/headers.
// The server action wraps this with auth + RPC + audit + revalidatePath.

import { UUID_RE } from '@/lib/uuid'

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/

export type RecalcInputError =
  | 'Invalid detachment id.'
  | 'Invalid date.'
  | 'From date must be on or before To date.'

export function validateRecalcInput(
  detachmentId: string,
  fromDate: string,
  toDate: string,
): { ok: true } | { error: RecalcInputError } {
  if (!UUID_RE.test(detachmentId)) return { error: 'Invalid detachment id.' }
  if (!DATE_RE.test(fromDate) || !DATE_RE.test(toDate)) return { error: 'Invalid date.' }
  if (fromDate > toDate) return { error: 'From date must be on or before To date.' }
  return { ok: true }
}
