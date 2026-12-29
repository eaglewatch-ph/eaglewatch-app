// lib/deployment-soundoff/pill.ts
//
// Pure, presentational mapping helpers for the Arrival Sound-off surfaces.
// No DB / no next/headers / no 'use client' — unit-testable and reusable by
// the pill component AND the relayed-capture modal (PHT wall-clock helpers).
//
// Kept separate from arrival-status.ts (the derivation engine) so the UI
// label/tone vocabulary lives in one place that every surface consumes.

import type { ArrivalStatus, ArrivalSatisfier } from './arrival-status'
import type { StatusTone } from '@/components/ui/status-chip'
import { formatPhtDateTime } from '@/lib/datetime/pht-datetime'

/**
 * Maps an ArrivalSatisfier to the subtle method suffix shown on confirmed pills.
 * `verified` (the guard self-filing) reads as "self"; the rest describe how the
 * arrival was inferred. Returned without surrounding punctuation so callers can
 * place it in a title attribute or a small suffix as they please.
 */
export function arrivalSatisfierLabel(by: ArrivalSatisfier): string {
  switch (by) {
    case 'verified': return 'self'
    case 'relayed':  return 'relayed'
    case 'dar':      return 'via DAR'
    case 'soundoff': return 'via soundoff'
  }
}

/**
 * Format how-late for display. Minutes up to an hour read as "+45m"; past 60
 * minutes it switches to hours with one decimal ("+1.5 hrs", "+10.5 hrs"),
 * dropping a trailing ".0" ("+2 hrs"). Returns '' for non-positive lateness.
 */
export function formatLateAmount(minutesLate: number): string {
  if (minutesLate <= 0) return ''
  if (minutesLate <= 60) return `+${minutesLate}m`
  const hrs = Math.round((minutesLate / 60) * 10) / 10
  const hrsStr = Number.isInteger(hrs) ? `${hrs}` : hrs.toFixed(1)
  return `+${hrsStr} hrs`
}

export type ArrivalPill = {
  /** The main pill text (including any "(+Nm)" suffix). */
  label: string
  /** A StatusChip tone (the chip draws its own icon, so labels carry no glyph). */
  tone: StatusTone
  /** A subtle, human description of how a confirmed arrival was satisfied, or null. */
  methodSuffix: string | null
  /** Full hover/title text for the pill. */
  title: string
}

/**
 * Derive the label + tone + tooltip for an ArrivalStatus.
 *
 *   pending             → warning "Arrival pending"
 *   overdue             → danger  "Arrival overdue"
 *   confirmed !late     → success "Arrived on time"
 *   confirmed late      → warning "Arrived late"  (+ " (+Nm)" only when minutesLate > 0)
 */
export function arrivalPillLabel(status: ArrivalStatus): ArrivalPill {
  if (status.state === 'pending') {
    return {
      label: 'Arrival pending',
      tone: 'warning',
      methodSuffix: null,
      title: 'Arrival not yet confirmed — within the grace window.',
    }
  }

  if (status.state === 'overdue') {
    return {
      label: 'Arrival overdue',
      tone: 'danger',
      methodSuffix: null,
      title: 'Arrival not confirmed past the deadline.',
    }
  }

  if (status.arrivalUnrecorded) {
    const through = status.satisfiedBy === 'dar' ? 'the DAR' : 'a daily sound-off'
    return {
      label: 'Arrival not recorded',
      tone: 'neutral',
      methodSuffix: null,
      title: status.satisfiedAt
        ? `First seen on duty ${formatPhtDateTime(status.satisfiedAt, 'medium')} through ${through}.`
        : 'Arrival not recorded.',
    }
  }

  // confirmed
  const methodSuffix = status.satisfiedBy ? arrivalSatisfierLabel(status.satisfiedBy) : null
  if (!status.late) {
    return {
      label: 'Arrived on time',
      tone: 'success',
      methodSuffix,
      title: methodSuffix ? `Arrived on time (${methodSuffix}).` : 'Arrived on time.',
    }
  }

  // late === true. minutesLate:0 is reachable (a sound-off a few seconds past
  // the shift start rounds to 0) — render just "Arrived late", NOT "(+0m)".
  // Past an hour, the amount reads in hours ("+1.5 hrs") via formatLateAmount.
  const amount = formatLateAmount(status.minutesLate ?? 0)
  const lateSuffix = amount ? ` (${amount})` : ''
  return {
    label: `Arrived late${lateSuffix}`,
    tone: 'warning',
    methodSuffix,
    title: methodSuffix
      ? `Arrived late${lateSuffix} (${methodSuffix}).`
      : `Arrived late${lateSuffix}.`,
  }
}

// ---------------------------------------------------------------------------
// PHT wall-clock helpers for the relayed-capture modal's <input datetime-local>
//
// These now live in lib/datetime/pht.ts as the single canonical pair (the same
// conversion was independently reimplemented in five places). Re-exported here
// so existing callers keep working — prefer importing from '@/lib/datetime/pht'
// in new code.
// ---------------------------------------------------------------------------

export { phtNowLocal, phtLocalToIso, isoToPhtLocal } from '@/lib/datetime/pht'

// ---------------------------------------------------------------------------
// Compact chip formatter for the masterlist / deployment surfaces
// ---------------------------------------------------------------------------

export type ArrivalChip = { label: string; tone: StatusTone }

/**
 * Compact secondary indicator for the masterlist / deployment surfaces. The
 * guard's primary status stays "On Duty"; this chip carries the arrival state.
 * Only the OPEN states produce a chip (a confirmed guard gets none — the caller
 * simply omits it). The detachment suffix is appended ONLY on a redeployment
 * (the pending arrival is for a different post than where the guard currently
 * sits) — see the design's row-4 rule. A null detachmentName degrades to the
 * plain label so the chip never renders a dangling "· ".
 */
export function formatArrivalChip(args: {
  state: 'pending' | 'overdue'
  detachmentName: string | null
  isRedeployment: boolean
}): ArrivalChip {
  const loc = args.isRedeployment && args.detachmentName ? ` · ${args.detachmentName}` : ''
  if (args.state === 'overdue') {
    return { label: `overdue${loc}`, tone: 'danger' }
  }
  return { label: args.isRedeployment && args.detachmentName ? `awaiting${loc}` : 'awaiting sound-off', tone: 'warning' }
}
