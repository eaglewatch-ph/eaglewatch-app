import { isStalled } from '@/lib/dashboard/anomalies/rules/stalled-discipline-predicate'
import { formatDatePHT } from '@/lib/datetime/pht'

export type CaseStatus =
  | { kind: 'for_ias_filing' }
  | { kind: 'voided' }
  | { kind: 'needs_action'; days: number; stalled: boolean }
  | { kind: 'actioned'; action: string }

/** PHT calendar date (YYYY-MM-DD) of an ISO timestamp, or a passthrough of a
 *  date-only string. PHT is UTC+8 with no DST. */
export function phtDateOf(iso: string): string {
  if (iso.length <= 10) return iso.slice(0, 10)
  return new Date(Date.parse(iso) + 8 * 3600 * 1000).toISOString().slice(0, 10)
}

/** Long PHT calendar date for display, accepting a timestamp OR a date-only
 *  string (e.g. ias_records.filed_at timestamps and date columns alike). */
export function formatCaseDate(iso: string | null | undefined): string {
  if (!iso) return '—'
  return formatDatePHT(phtDateOf(iso))
}

/** Whole days from `from` (ISO ts or YYYY-MM-DD) to `to` (YYYY-MM-DD), PHT. */
export function diffDaysPHT(from: string, to: string): number {
  const a = Date.parse(phtDateOf(from) + 'T12:00:00Z')
  const b = Date.parse(to + 'T12:00:00Z')
  return Math.round((b - a) / 86_400_000)
}

export function deriveCaseStatus(input: {
  hasIas: boolean
  voidedAt: string | null
  actionTaken: string | null
  filedAt: string | null
  today: string
}): CaseStatus {
  if (!input.hasIas) return { kind: 'for_ias_filing' }
  if (input.voidedAt) return { kind: 'voided' }
  const action = input.actionTaken?.trim()
  if (action) return { kind: 'actioned', action }
  const days = input.filedAt ? diffDaysPHT(input.filedAt, input.today) : 0
  // Reuse the anomaly's stalled predicate so the page and dashboard agree.
  const stalled = isStalled(input.filedAt, input.actionTaken, input.today)
  return { kind: 'needs_action', days, stalled }
}
