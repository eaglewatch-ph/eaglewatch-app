// lib/movements/format.ts
//
// Server-safe pure formatter helpers for guard movement dates and types.
// Imported by GuardMovementSection (re-exported for backwards-compat),
// and by any server component that needs to format movement dates without
// pulling in a 'use client' module.
// Do not import from any 'use client' module in this file.

import { PRINTABLE_MOVEMENT_TYPES } from './labels'
import { isSystemFiledAo, type SystemFiledRow } from './system-filed'

/**
 * Format a person's name for a signature line as natural "First Last".
 * Employee records store `full_name` in sortable "Last, First M." form; on a
 * printed order (Assignment Order signature line, DDO guard name, the
 * promotion-order DC name) the natural "First Last" reads better. The
 * promotion-order roster table uses sortable "Last, First" instead — see
 * `formatRosterName` in `lib/promotion-order/format-pure`. Prefers the explicit
 * first/last columns; falls back to splitting a "Last, First" full_name;
 * otherwise returns full_name verbatim. Empty in → empty out (callers render
 * their own "—" placeholder for that case).
 */
export function formatSignatoryName(p: {
  first_name?: string | null
  last_name?: string | null
  full_name?: string | null
}): string {
  const first = (p.first_name ?? '').trim()
  const last = (p.last_name ?? '').trim()
  if (first && last) return `${first} ${last}`
  const full = (p.full_name ?? '').trim()
  if (full.includes(',')) {
    const [lastPart, firstPart] = full.split(',').map((s) => s.trim())
    if (firstPart) return `${firstPart} ${lastPart}`
  }
  return full
}

/**
 * Format a date string (YYYY-MM-DD) as "Jan 1, 2026".
 * Returns "—" for null/empty input.
 */
export function fmtDate(d: string | null): string {
  if (!d) return '—'
  return new Date(d + 'T12:00:00Z').toLocaleDateString('en-PH', {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
  })
}

/**
 * Compact date(-range) renderer for the queue/records tables.
 *   no end           → "Jan 1, 2026"
 *   same month/year  → "Jan 1-5, 2026 (5 days)"
 *   different months → "Jan 28 - Feb 3, 2026 (7 days)"
 *   cross-year       → "Dec 28, 2025 - Jan 3, 2026 (7 days)"
 * Returns "—" for null/empty start.
 */
export function fmtDateRange(start: string | null, end: string | null): string {
  if (!start) return '—'
  const s = new Date(start + 'T12:00:00Z')
  if (!end || end === start) {
    return s.toLocaleDateString('en-PH', {
      month: 'short',
      day: 'numeric',
      year: 'numeric',
    })
  }
  const e = new Date(end + 'T12:00:00Z')
  const days = Math.round((e.getTime() - s.getTime()) / 86_400_000) + 1
  const dayLabel = `${days} day${days === 1 ? '' : 's'}`
  const sameYear  = s.getUTCFullYear() === e.getUTCFullYear()
  const sameMonth = sameYear && s.getUTCMonth() === e.getUTCMonth()
  if (sameMonth) {
    const month = s.toLocaleDateString('en-PH', { month: 'short' })
    return `${month} ${s.getUTCDate()}-${e.getUTCDate()}, ${s.getUTCFullYear()} (${dayLabel})`
  }
  const startStr = sameYear
    ? s.toLocaleDateString('en-PH', { month: 'short', day: 'numeric' })
    : s.toLocaleDateString('en-PH', { month: 'short', day: 'numeric', year: 'numeric' })
  const endStr = e.toLocaleDateString('en-PH', {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
  })
  return `${startStr} - ${endStr} (${dayLabel})`
}

/**
 * Returns true for movement types that have a system-generated printable
 * order (Assignment Order / Interview Order / OJT Order).
 */
export function isPrintableMovement(type: string): boolean {
  return PRINTABLE_MOVEMENT_TYPES.has(type)
}

/** The columns the row-based printable predicates read: the movement type, plus (for the system-filed rule) who filed it. */
export type PrintableRow = SystemFiledRow & { movement_type: string }

/**
 * [X1] THE row-based "does this row have an order to print?" predicate, used by every Print / Print AO affordance
 * (queue, records, tracker, mobile cards, detail page, drawer, arrival popup) and by the print route and bulk print.
 * An AO-like type AND not a system-filed assignment order: a return the roster import or the stale-leave sweep filed
 * is bookkeeping, no one issued an order, so there is no paperwork to print. A row that lacks `submitted_by` is read
 * as filed by a person (the predicate cannot tell otherwise), so callers must select `submitted_by` and `notes`.
 */
export function isPrintableRow(row: PrintableRow): boolean {
  return isPrintableMovement(row.movement_type) && !isSystemFiledAo(row)
}

/**
 * Watermark word for a VOID order, keyed by review_status. A void order stays
 * viewable/printable (for records), but the rendered document is stamped with
 * this word so it can never be mistaken for an active order. The same two
 * statuses define "void" for `isPrintableForReview` below — one source of truth.
 */
const ORDER_VOID_STATUS_LABELS: Record<string, string> = {
  cancelled: 'CANCELLED',
  withdrawn: 'WITHDRAWN',
}

/**
 * Returns the watermark word ('CANCELLED' / 'WITHDRAWN') for a void order, or
 * null when the order is live. Drives the diagonal VOID stamp on the printable.
 */
export function orderVoidLabel(reviewStatus: string): string | null {
  return ORDER_VOID_STATUS_LABELS[reviewStatus] ?? null
}

/**
 * Returns true when an AO-like row should expose its View / Print link in a
 * dense LIST surface (queue, records, tracker, mobile). The type must be
 * printable AND the order must not be void (cancelled/withdrawn) — void orders
 * are terminal, so we don't clutter list rows with their print links.
 *
 * This intentionally allows `deployed` — the state an admin-filed Assignment
 * Order lands in (#244, never `acknowledged`) — plus `pending` / `flagged` /
 * `needs_review`. (Previously this required `=== 'acknowledged'`, which
 * silently hid the link for EVERY admin-filed AO, since those are `deployed`.)
 *
 * DETAIL surfaces (the full editor, the View drawer, the arrival AO popup) use
 * `isPrintableMovement` instead — they show the View/Print affordance for ANY
 * AO-like row including void ones, and the document carries the VOID watermark.
 */
export function isPrintableForReview(type: string, reviewStatus: string): boolean {
  return isPrintableMovement(type) && orderVoidLabel(reviewStatus) === null
}

/** `isPrintableForReview` for a whole row: the list-surface gate that also hides Print on a system-filed AO ([X1]). */
export function isPrintableForReviewRow(row: PrintableRow & { review_status: string }): boolean {
  return isPrintableRow(row) && orderVoidLabel(row.review_status) === null
}

/**
 * Button / link label for an AO-like printable order, by movement type. Single
 * source of truth so the label stays consistent across the queue, records,
 * tracker, drawer, and the full-editor page.
 */
export function orderPrintLabel(type: string): string {
  return type === 'for_interview' ? 'Print Interview Order'
       : type === 'for_ojt'       ? 'Print OJT Order'
       :                            'Print Assignment Order'
}

/**
 * Structured version of `fmtDateRange` — returns the date range and the day
 * count as separate strings so the table column can render them on two
 * lines consistently (date on line 1, "(N days)" on line 2). The plain
 * string version uses parentheses inline, which wrapped inconsistently as
 * the column width changed.
 */
export function fmtDateRangeParts(
  start: string | null,
  end: string | null,
): { dateRange: string; dayLabel: string | null } {
  if (!start) return { dateRange: '—', dayLabel: null }
  const s = new Date(start + 'T12:00:00Z')
  if (!end || end === start) {
    return {
      dateRange: s.toLocaleDateString('en-PH', {
        month: 'short', day: 'numeric', year: 'numeric',
      }),
      dayLabel: null,
    }
  }
  const e = new Date(end + 'T12:00:00Z')
  const days = Math.round((e.getTime() - s.getTime()) / 86_400_000) + 1
  const dayLabel = `${days} day${days === 1 ? '' : 's'}`
  const sameYear  = s.getUTCFullYear() === e.getUTCFullYear()
  const sameMonth = sameYear && s.getUTCMonth() === e.getUTCMonth()
  if (sameMonth) {
    const month = s.toLocaleDateString('en-PH', { month: 'short' })
    return {
      dateRange: `${month} ${s.getUTCDate()}-${e.getUTCDate()}, ${s.getUTCFullYear()}`,
      dayLabel,
    }
  }
  const startStr = sameYear
    ? s.toLocaleDateString('en-PH', { month: 'short', day: 'numeric' })
    : s.toLocaleDateString('en-PH', { month: 'short', day: 'numeric', year: 'numeric' })
  const endStr = e.toLocaleDateString('en-PH', {
    month: 'short', day: 'numeric', year: 'numeric',
  })
  return { dateRange: `${startStr} - ${endStr}`, dayLabel }
}

/** A `fmtDateRangeParts` range cut into the pieces a narrow column draws unbroken: two dates break between them ("– " leads the
 *  second); a same-month range or a single date may break after its comma ("Nov 28-30," / "2026"), never inside a date. */
export function dateRangePieces(dateRange: string): string[] {
  const [from, to] = dateRange.split(' - ')
  if (to) return [from, `– ${to}`]
  return from.split(/(?<=,) /)
}
