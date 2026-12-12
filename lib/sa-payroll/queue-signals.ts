// lib/sa-payroll/queue-signals.ts
//
// Client-safe row signals for the SA Payroll Approval queue (no server imports —
// queue-config.tsx is a 'use client' module and re-exports these). The server
// computes them in queue-annotations.ts; the pills and CSV only render them.

/** Pending rows only. Absent (null) means "re-checked and unchanged". */
export type QueueVerification =
  | { kind: 'changed'; storedHours: number; currentHours: number }
  | { kind: 'legacy' }
  | { kind: 'unavailable' }

/** Draft rows only: the SA's latest Submit was refused. `href` is the SA's own
 *  payroll page on the canonical period, where the open duties are listed. */
export type RefusedSubmitInfo = { at: string; openDutyCount: number | null; href: string }

/** Waiting SA correction requests whose target day is in this row's period (null = none waiting, or unknown: see `pendingUnavailable`). */
export type PendingCorrectionsInfo = { count: number; href: string }

/** The ONE "couldn't check" default: approval-check seeds it for every id it cannot
 *  verify, queue-annotations falls back to it for a missing verdict, and
 *  unannotatedSignals renders it for a pending row with no annotation. Frozen so no
 *  caller can mutate a shared default into something that reads as clean. */
export const UNAVAILABLE_VERDICT: Readonly<{ kind: 'unavailable' }> = Object.freeze({ kind: 'unavailable' })

/** The shared "stored before input fingerprints existed, so nothing to compare" verdict. Frozen like UNAVAILABLE_VERDICT. */
export const LEGACY_VERDICT: Readonly<{ kind: 'legacy' }> = Object.freeze({ kind: 'legacy' })

/** Anything not provably unchanged and not a known state is `unavailable` — an
 *  unrecognised verdict must never read as a clean row. */
export function toQueueVerification(
  v: { kind: string; storedHours?: number; currentHours?: number } | undefined,
): QueueVerification | null {
  if (!v || v.kind === 'match') return null
  if (v.kind === 'changed') return { kind: 'changed', storedHours: v.storedHours ?? 0, currentHours: v.currentHours ?? 0 }
  // The shared frozen constants, never a fresh literal: `=== UNAVAILABLE_VERDICT` has to stay true after the conversion.
  return v.kind === 'legacy' ? LEGACY_VERDICT : UNAVAILABLE_VERDICT
}

/** What a row renders with when no annotation exists for it. A failed or missing
 *  read is unknown, never zero: a pending row is `unavailable` (never read as
 *  unchanged) and a draft's Submit history is flagged unreadable (never read as
 *  "never refused"; draft rows only, i.e. `submittedAt` null, like annotateQueueRows).
 *  The page and the CSV export both fall back to this. */
export function unannotatedSignals(queueStatus: string, submittedAt: string | null): {
  verification: QueueVerification | null
  refusedSubmit: RefusedSubmitInfo | null
  refusalsUnavailable: boolean
  pendingCorrections: PendingCorrectionsInfo | null
  pendingUnavailable: boolean
  fixesApplied: number
  fixesUnavailable: boolean
} {
  return {
    // The waiting-requests read is unknown for an unannotated row, never zero.
    pendingCorrections: null,
    pendingUnavailable: true,
    // Same for the applied-fix count: an unannotated row is unknown, never "no fixes".
    fixesApplied: 0,
    fixesUnavailable: true,
    verification: queueStatus === 'pending' ? UNAVAILABLE_VERDICT : null,
    refusedSubmit: null,
    // Draft rows only (submitted_at null) — same rule as annotateQueueRows.
    refusalsUnavailable: submittedAt === null,
  }
}
