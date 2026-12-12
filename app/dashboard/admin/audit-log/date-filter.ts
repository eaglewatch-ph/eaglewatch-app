// Shared PHT-day date-range filter for the Audit Log page and its CSV
// export — kept as one pure helper so the two can never drift (the export
// must show exactly the rows the screen shows). `from`/`to` are Manila
// calendar dates ("YYYY-MM-DD") from the filter bar's date pickers.
import { phtDayBoundsUtc } from '@/lib/datetime/pht'

export type AuditLogDateBounds = { gte?: string; lte?: string }

// Rolling window: `hours` bounds created_at at now - hours (the Blocked-actions alert counts the last 24 h and links
// with hours=24). Capped at 90 days, the same horizon as the actor filter.
export const AUDIT_LOG_MAX_WINDOW_HOURS = 24 * 90

/**
 * A positive integer number of hours, clamped to the max (any all-digit value, however long); anything else (missing, 0,
 * negative, fractional, text) is null. A repeated `?hours=` arrives from Next as an array: take the first value, as
 * URLSearchParams.get does for the filter bar and the CSV export, so all three agree.
 */
export function parseAuditLogHours(raw?: string | string[] | null): number | null {
  const first = Array.isArray(raw) ? raw[0] : raw
  if (!first || !/^\d+$/.test(first)) return null
  const n = Number(first)
  if (n <= 0) return null
  return Math.min(n, AUDIT_LOG_MAX_WINDOW_HOURS)
}

// When both `from` and `hours` give a lower bound the LATER one wins, as a single gte.
export function auditLogDateBounds(from?: string | null, to?: string | null, hours?: number | null, nowMs?: number): AuditLogDateBounds {
  const bounds: AuditLogDateBounds = {}
  if (from) bounds.gte = phtDayBoundsUtc(from).gteUtc
  if (to) bounds.lte = phtDayBoundsUtc(to).lteUtc
  if (hours && nowMs !== undefined) {
    const cutoff = new Date(nowMs - hours * 3_600_000).toISOString()
    if (!bounds.gte || cutoff > bounds.gte) bounds.gte = cutoff
  }
  return bounds
}
