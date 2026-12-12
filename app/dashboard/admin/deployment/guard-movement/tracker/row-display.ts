// Pure display helpers shared by the Out Guards table (TrackerSection) and the phone cards
// (MovementMobileCardList), so both say the same thing on the same row. No React, no clock reads:
// `today` is always the server-computed PHT date.

import type { Row } from '@/lib/movements/types'
import { MOVEMENT_LABEL } from '@/lib/movements/labels'
import { fmtDateRangeParts } from '@/lib/movements/format'
import { statusPill } from '@/components/admin/queue-page/tokens'
import { hasRelieverFigures } from '../RelieverCoverageCell'
import { isStaleAwolReport, showsAwolChip, statusDiffersFromReport } from './bucket'

/** Whole days from a YYYY-MM-DD date up to `today` (noon-UTC anchored); null when absent or in the future. */
export function daysSince(from: string | null | undefined, today: string): number | null {
  if (!from) return null
  const f = new Date(from.slice(0, 10) + 'T12:00:00Z').getTime()
  const t = new Date(today + 'T12:00:00Z').getTime()
  if (f > t) return null
  return Math.round((t - f) / 86_400_000)
}

/** "Nov 10, 2026" from a YYYY-MM-DD date — one format on every row. */
export function fmtLongDate(date: string): string {
  return new Date(date.slice(0, 10) + 'T12:00:00Z').toLocaleDateString('en-PH', {
    month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC',
  })
}

export type DateLines = {
  /** First line: the start (effective) date, or "—". */
  date: string
  /** "Out for 17 days" or "Start date not recorded". */
  outFor: string
  /** Red "10 days overdue" when the expected return passed. */
  overdue: string | null
  /** Green "Returns in 3 days" / "Returns tomorrow" (on leave). */
  returns: string | null
  /** The "Due back in 1–2 days" / "Due back today" chip text. */
  dueBack: string | null
}

export const plural = (n: number, unit: string) => `${n} ${unit}${n === 1 ? '' : 's'}`

/** The Date column's lines. Movement-backed: effective date; status-only: out-since. */
export function dateLines(r: Row, today: string): DateLines {
  const start = r.is_status_only ? (r.out_since ?? null) : (r.effective_date || r.out_since || null)
  const n = daysSince(start, today)
  const until = r.days_until_return ?? null
  return {
    date: start ? fmtLongDate(start) : '—',
    outFor: start ? `Out for ${plural(n ?? 0, 'day')}` : 'Start date not recorded',
    overdue: r.days_overdue != null ? `${plural(r.days_overdue, 'day')} overdue` : null,
    returns: until != null ? (until === 1 ? 'Returns tomorrow' : `Returns in ${plural(until, 'day')}`) : null,
    dueBack: r.expected_return === today && !r.is_status_only
      ? 'Due back today'
      : until === 1 || until === 2 ? 'Due back in 1–2 days' : null,
  }
}

/** The chip's movement type: the CURRENT status when it differs from the latest report (#2608). */
export function displayMovementType(r: Row): string {
  return statusDiffersFromReport(r) && r.current_status ? r.current_status : r.movement_type
}

const label = (t: string | null | undefined) => (t ? (MOVEMENT_LABEL[t] ?? t.replace(/_/g, ' ')) : '')

/** The small "was" line under the movement chip. */
export function wasLine(r: Row): string {
  if (r.is_status_only) return r.out_since ? 'Status changed on the profile' : 'No status history'
  // A stale report's prior_status belongs to an old episode: an overdue leave now captions with its own status.
  const awolFromLeave = isStaleAwolReport(r)
    ? (r.is_awol_unverified ? r.current_status : null)
    : r.movement_type === 'awol_unverified' ? r.prior_status : r.is_awol_unverified ? r.movement_type : null
  if (awolFromLeave) return `from ${label(awolFromLeave)}`
  if (statusDiffersFromReport(r)) return `Latest report: ${label(r.movement_type)}`
  return ''
}

/** True for a status-only row a bulk "File missing records" may act on (no report waiting for review). */
export function isBulkSelectable(r: Row): boolean {
  return !!r.is_status_only && !r.pending_report
}


// ── Phone card face (design §10.2): at most two chips and ONE fact line ──────────────────────────────

export type CardTab = 'out-guards' | 'new-guards' | 'records'
export type CardChip =
  | { kind: 'movement'; type: string }                       // rendered with <MovementChip type>
  | { kind: 'status'; label: string; cls: string }           // rendered as a pill with `cls`

/** No movement record behind this row: an Out Guards status-only row, or a New Guards employee with no
 *  acknowledged report for the current stage (the page emits id '' and a placeholder review_status). The ONE
 *  predicate every layout uses (chips, card, table, Details) — never `r.is_status_only` or `!r.id` alone. */
export function hasNoRecord(r: Row): boolean {
  return !!r.is_status_only || !r.id
}

/** Chip 1 = the movement; chip 2 = the one status that changes what to do (never both a review pill and a note). */
export function cardChips(r: Row, tab: CardTab): CardChip[] {
  const chips: CardChip[] = [{ kind: 'movement', type: showsAwolChip(r) ? 'awol_unverified' : displayMovementType(r) }]
  if (hasNoRecord(r)) {
    chips.push({
      kind: 'status',
      label: r.pending_report ? 'Report waiting for review' : 'No record on file',
      cls: 'bg-amber-50 text-amber-800 border border-amber-200',
    })
  } else if (r.review_status === 'approved_back_to_duty') {
    chips.push({ kind: 'status', label: 'Cleared, waiting for assignment order', cls: 'bg-blue-100 text-blue-800' })
  } else if (tab === 'records' || tab === 'new-guards') {
    chips.push({ kind: 'status', ...statusPill(r.review_status) })
  }
  return chips
}

/** The card's one fact line (plain text, no links). */
export function cardFact(r: Row, tab: CardTab, today: string): string {
  if (tab === 'records') {
    const { dateRange, dayLabel } = fmtDateRangeParts(r.effective_date, r.expected_return)
    return `${dateRange}${dayLabel ? ` (${dayLabel})` : ''}`
  }
  if (tab === 'new-guards') {
    const n = daysSince(r.out_since, today)
    return r.out_since ? `In this stage ${plural(n ?? 0, 'day')} · since ${fmtLongDate(r.out_since)}` : 'In this stage — start date not recorded'
  }
  const dl = dateLines(r, today)
  const base = dl.date === '—' ? dl.outFor : `${dl.outFor} · since ${dl.date}`
  const extra = dl.dueBack === 'Due back today'
    ? 'Due back today'
    : dl.overdue
      ?? (hasRelieverFigures(r.relievers) && r.relievers.status === 'LACKING' ? `lacking ${plural(r.relievers.lackingRelievers, 'reliever')}` : null)
  return extra ? `${base} · ${extra}` : base
}
