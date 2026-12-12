// lib/non-conforming-tags.ts

import { diffDaysPHT, phtDateOf, phtDayBoundsUtc } from '@/lib/datetime/pht'

/**
 * Days between tag_date and today. Used to render the "Days open" cell.
 * Returns 0 if tag_date is today or in the future.
 *
 * `now` is required — a client-side default (`new Date()`) would read the
 * device clock during render, which can disagree with the server-rendered
 * HTML and fail hydration (#418). Server callers pass `new Date()` /
 * `new Date(Date.now())` themselves; client callers thread a server-computed
 * `nowMs` prop through as `new Date(nowMs)`.
 */
export function daysLapsed(tagDate: string | Date, now: Date): number {
  // Both ends are PHT calendar days: the UTC day of `now` is still yesterday from 00:00 to 08:00 PHT.
  const tag = typeof tagDate === 'string' ? tagDate : phtDateOf(tagDate.toISOString())
  const today = phtDateOf(now.toISOString())
  return Math.max(0, diffDaysPHT(tag, today))
}

/**
 * Days past target_date (the "Overdue · Nd" chip). Counts from the due date, not from the tag date: a tag created
 * 20 days ago and due 2 days ago is 2 days overdue. 0 when the target is today, in the future, or absent.
 *
 * `now` is required — see {@link daysLapsed}.
 */
export function daysOverdue(targetDate: string | null, now: Date): number {
  if (!targetDate) return 0
  return Math.max(0, diffDaysPHT(targetDate, phtDateOf(now.toISOString())))
}

/**
 * A tag is overdue when it's unresolved AND target_date is in the past.
 *
 * `now` is required — see {@link daysLapsed}.
 */
export function isOverdue(tag: { target_date: string | null; resolved_at: string | null }, now: Date): boolean {
  if (tag.resolved_at) return false
  if (!tag.target_date) return false
  const target = new Date(phtDayBoundsUtc(tag.target_date).lteUtc)
  return target.getTime() < now.getTime()
}

const AUDIT_DIFF_FIELDS = [
  'label_id', 'target_date', 'action_taken', 'person_responsible',
  'remarks', 'blocks_assignment_orders', 'resolved_at',
] as const

export type AuditDiffEntry = { field: string; before: unknown; after: unknown }

/**
 * Returns the changed fields between two snapshots from the audit table.
 * Only diffs fields that admins actually edit.
 */
export function diffAuditRow(before: Record<string, any> | null, after: Record<string, any> | null): AuditDiffEntry[] {
  if (!before || !after) return []
  const out: AuditDiffEntry[] = []
  for (const f of AUDIT_DIFF_FIELDS) {
    const b = before[f]
    const a = after[f]
    if (b !== a) out.push({ field: f, before: b ?? null, after: a ?? null })
  }
  return out
}
