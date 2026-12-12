// Pure Service-Record helpers for the supervisor roster. Dependency-free +
// timezone-explicit (caller passes today's PHT date) so safe on server+client
// and trivially unit-testable. Mirrors lib/tenure.ts conventions (invariant #5).
import { formatTenure } from '@/lib/tenure'

/** "Jan 5, 2020" from a YYYY-MM-DD string, noon-UTC anchored. Null if missing/invalid. */
export function formatShortDate(iso: string | null | undefined): string | null {
  if (!iso) return null
  const d = new Date(`${iso}T12:00:00Z`)
  if (Number.isNaN(d.getTime())) return null
  return d.toLocaleDateString('en-PH', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' })
}

/** "Jan 5, 2020 · 6y 5m" (date + tenure), or just the date when tenure can't be
 *  computed (future start), or null when there's no usable start date. */
export function formatTenureWithDate(startISO: string | null | undefined, todayISO: string): string | null {
  const date = formatShortDate(startISO)
  if (!date) return null
  const tenure = formatTenure(startISO, todayISO)
  return tenure ? `${date} · ${tenure}` : date
}

export type DetMovement = {
  detachmentId: string | null
  priorDetachmentId: string | null
  effectiveDate: string | null
  reviewStatus: string
}

const APPLIED_REVIEW = new Set(['deployed', 'borrowed', 'acknowledged'])

/** Hybrid "assigned here since". Exact when an applied assignment/borrow movement
 *  arrived INTO the current detachment (prior != current); else estimate from the
 *  hire date; else null. */
export function resolveDetachmentSince(
  movements: DetMovement[],
  currentDetId: string,
  startISO: string | null | undefined,
): { since: string | null; estimated: boolean } {
  let exact: string | null = null
  for (const m of movements) {
    if (m.detachmentId !== currentDetId) continue
    if (m.priorDetachmentId === currentDetId) continue          // not an arrival
    if (!APPLIED_REVIEW.has(m.reviewStatus)) continue
    if (!m.effectiveDate) continue
    if (!exact || m.effectiveDate > exact) exact = m.effectiveDate
  }
  if (exact) return { since: exact, estimated: false }
  if (startISO) return { since: startISO, estimated: true }
  return { since: null, estimated: false }
}

/** "1. AWOL – Jan 1, 2026" or "2. Tardiness" when no date. */
export function formatOffenseLine(
  i: number,
  e: { label: string; dateLabel: string | null },
): string {
  return `${i}. ${e.label}${e.dateLabel ? ` – ${e.dateLabel}` : ''}`
}

/** Raw `employee_offenses` row shape shared by the roster + limited profile. */
export type OffenseRow = { kind: string; deviation: string | null; date_reported: string | null }

/**
 * ONE guard's `employee_offenses` rows → display lines: kind==='offense' only,
 * date_reported DESC with nulls last (stable sort — ties keep input order),
 * capped (default 20), label falling back to '(no deviation)'. Pure — does not
 * mutate `rows`. Both the roster expander and the limited guard profile render
 * from this, so their numbers can never drift apart.
 */
export function selectTopOffenses(
  rows: OffenseRow[],
  cap = 20,
): { label: string; dateLabel: string | null }[] {
  return rows
    .filter((r) => r.kind === 'offense')   // filter() copies, so sort() below doesn't mutate the input
    .sort((a, b) => {
      if (!a.date_reported && !b.date_reported) return 0
      if (!a.date_reported) return 1
      if (!b.date_reported) return -1
      return b.date_reported.localeCompare(a.date_reported)
    })
    .slice(0, cap)
    .map((r) => ({ label: r.deviation ?? '(no deviation)', dateLabel: formatShortDate(r.date_reported) }))
}

/** Count of kind==='warning' rows among ONE guard's `employee_offenses` rows. */
export function countWarnings(rows: OffenseRow[]): number {
  return rows.reduce((n, r) => (r.kind === 'warning' ? n + 1 : n), 0)
}
