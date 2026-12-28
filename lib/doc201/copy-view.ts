// lib/doc201/copy-view.ts
// Client-safe, pure view-models for the hard / soft copy surfaces (T9a): projection rows grouped per guard x document cell, the
// receipt / promise history lines, the "Previous scans" lines, and the guard's own "You promised ..." sentence. Every date is a PHT
// day key or timestamp rendered through lib/datetime (invariant #5); `today` is always a parameter.

import { diffDaysPHT, formatShortDatePHT, phtDateOf } from '@/lib/datetime/pht'
import type { CopyStatusRow, PromiseDeliveryRow } from '@/lib/doc201/copy-badges'

export const cellKey = (employeeId: string, docKey: string) => `${employeeId}:${docKey}`

/** Projection rows grouped per cell, the pending-renewal lane FIRST (R9-3: it is the default for new actions). */
export function groupCopyRows(rows: CopyStatusRow[]): Record<string, CopyStatusRow[]> {
  const out: Record<string, CopyStatusRow[]> = {}
  for (const r of rows) (out[cellKey(r.employee_id, r.doc_key)] ??= []).push(r)
  for (const list of Object.values(out)) list.sort((a, b) => (a.lane === b.lane ? 0 : a.lane === 'pending' ? -1 : 1))
  return out
}

/** The lane the action buttons act on by default: the pending renewal when there is one, else the current document. */
export const primaryRow = (rows: CopyStatusRow[] | undefined): CopyStatusRow | null =>
  rows?.find((r) => r.lane_state === 'active') ?? rows?.[0] ?? null

// ---------------------------------------------------------------------------------------------------------- ledger history

/** One ledger row (doc201_hard_copy_receipts) shaped for the history list; names resolved on the server. */
export type LedgerEntry = {
  id: number
  action: 'received' | 'promised' | 'cleared'
  docKey: string
  docLabel: string
  lane: 'current' | 'pending'
  receivedOn: string | null
  note: string | null
  promiseKind: 'will_submit' | 'collected' | null
  promisedBy: string | null
  collectedOn: string | null
  promiserRole: 'guard' | 'supervisor' | 'hr' | null
  promiserName: string | null
  recordedByName: string | null
  /** ISO timestamp the row was written. */
  createdAt: string
  /** Another (clearing) row undid this one. */
  undone: boolean
  /** Materialised from another row by a carry (a renewal's paper following the new version). */
  carried: boolean
  versionCheck: 'mismatch' | null
  promiseId: string | null
}

const day = (d: string) => formatShortDatePHT(d, { year: true })
const ROLE: Record<string, string> = { guard: 'guard', supervisor: 'supervisor', hr: 'HR' }

/** "Received 12 Nov 2026 by Ana HR — note" / "Promised by 20 Nov 2026 (guard Juan Cruz) · recorded by ..." / "Undone". */
export function ledgerLine(e: LedgerEntry): string {
  const by = e.recordedByName ? ` · by ${e.recordedByName}` : ''
  const when = ` · ${day(phtDateOf(e.createdAt))}`
  const lane = e.lane === 'pending' ? ' · for the pending renewal' : ''
  const tail = `${by}${when}${lane}${e.carried ? ' · carried' : ''}`
  switch (e.action) {
    case 'received':
      return `Received ${e.receivedOn ? day(e.receivedOn) : ''}${e.note ? ` — ${e.note}` : ''}${tail}`.replace('Received  ', 'Received ')
    case 'promised': {
      const who = e.promiserName ? ` (${ROLE[e.promiserRole ?? 'guard'] ?? 'guard'} ${e.promiserName})` : e.promiserRole ? ` (${ROLE[e.promiserRole]})` : ''
      return e.promiseKind === 'collected'
        ? `Original collected${e.collectedOn ? ` ${day(e.collectedOn)}` : ''}${who}, to be handed to HR by ${e.promisedBy ? day(e.promisedBy) : '—'}${tail}`
        : `Due date set to ${e.promisedBy ? day(e.promisedBy) : '—'}${who}${tail}`
    }
    default: return `Undone${tail}`
  }
}

/** HR-facing delivery sentence for the ACTIVE promise ("Reminder sent 6 Nov", "Email failed"); null = nothing to say. */
export function deliveryLine(d: PromiseDeliveryRow | undefined | null): string | null {
  if (!d) return null
  switch (d.state) {
    case 'sent': return d.sent_at ? `Reminder sent ${formatShortDatePHT(phtDateOf(d.sent_at))}` : 'Reminder sent'
    case 'failed': return 'Email failed'
    case 'pending':
    case 'sending': return 'Reminder queued'
    default: return null   // suppressed: a receipt / opt-out made it unnecessary; nothing for HR to chase
  }
}

// ------------------------------------------------------------------------------------------------------------ scan history

/** One doc201_scan_history row shaped for the "Previous scans (n)" panel. */
export type ScanHistoryEntry = {
  id: number
  docKey: string
  docLabel: string
  forExpiry: string | null
  uploadedAt: string | null
  uploadedByName: string | null
  supersededAt: string
  supersededByName: string | null
  reason: 'renewal' | 'replaced' | 'record_deleted' | 'backfill'
  purgedAt: string | null
  /** A purge is under way (object deletion not yet stamped): shown as removed-pending, never viewable. */
  purgePending: boolean
}

const REASON: Record<ScanHistoryEntry['reason'], string> = {
  renewal: 'Replaced by a renewal', replaced: 'Scan replaced', record_deleted: 'Record deleted', backfill: 'Earlier scan (from the audit trail)',
}
export const scanReasonText = (r: ScanHistoryEntry['reason']) => REASON[r] ?? r

// ------------------------------------------------------------------------------------------------------- the guard's own text

/**
 * The guard's own sentence about the paper copy ("You promised the original by 20 Nov · due in 2 days", "... overdue 3 days",
 * "Your original is with Cruz since 6 Nov"). null when there is nothing to say (no promise, nothing handed over).
 */
export function guardCopySentence(row: CopyStatusRow, today: string): string | null {
  if (row.lane_state !== 'active') return null
  if (row.possession === 'with_supervisor') {
    const who = row.collected_by_name?.trim() || 'your supervisor'
    return `Your original is with ${who}${row.collected_on ? ` since ${formatShortDatePHT(row.collected_on)}` : ''}`
  }
  if (row.possession === 'with_hr' || row.deadline === 'none' || !row.due_date) return null
  const left = diffDaysPHT(today, row.due_date)   // days from today to the due date
  const when = left > 0 ? `due in ${left} day${left === 1 ? '' : 's'}` : left === 0 ? 'due today'
    : `overdue ${-left} day${left === -1 ? '' : 's'}`
  const overdue = row.overdue_days != null && row.deadline === 'overdue' ? `overdue ${row.overdue_days} day${row.overdue_days === 1 ? '' : 's'}` : when
  return `Your original is due ${formatShortDatePHT(row.due_date)} · ${overdue}`
}
