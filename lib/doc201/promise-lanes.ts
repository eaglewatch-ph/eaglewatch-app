// lib/doc201/promise-lanes.ts
// Client-safe, pure: which "lane" a promise / collected mark / receipt lands on while a renewal is pending (plan R9-3), and the
// one-click "Confirm received" input built from a collected mark (R7-2). `uq_drs_pending` allows at most one pending submission per
// guard x type, so the lane is decidable: when one exists the dialogs DEFAULT to it ("For the renewal submitted 6 Nov — pending"),
// and the current-document lane stays selectable ("For the current document — expires 1 Mar 2026").

import { phtDateOf, formatShortDatePHT } from '@/lib/datetime/pht'
import type { CopyStatusRow } from '@/lib/doc201/copy-badges'
import type { RecordHardCopyInput } from '@/lib/doc201/copy-actions'

export type PromiseLaneTarget =
  | { kind: 'current'; expectedGeneration: string }
  | { kind: 'pending'; submissionId: string }

export type PromiseLaneOption = {
  lane: 'current' | 'pending'
  label: string
  target: PromiseLaneTarget
}

const day = (d: string) => formatShortDatePHT(d, { year: true })

/**
 * The selectable lanes of one guard x document, DEFAULT FIRST (pending before current). `rows` are the projection rows of that
 * document (doc201_copy_status); `submittedAt` maps a pending submission id to its submitted_at timestamp (ISO). A cancelled lane
 * (rejected / withdrawn renewal) is never offered; a current lane needs a document (a generation to compare-and-swap on).
 */
export function buildLaneOptions(rows: CopyStatusRow[], submittedAt: Record<string, string | null | undefined>): PromiseLaneOption[] {
  const out: PromiseLaneOption[] = []
  for (const r of rows) {
    if (r.lane_state !== 'active') continue
    if (r.lane === 'pending' && r.submission_id) {
      const at = submittedAt[r.submission_id]
      out.push({
        lane: 'pending',
        label: `For the renewal submitted${at ? ` ${day(phtDateOf(at))}` : ''} — pending`,
        target: { kind: 'pending', submissionId: r.submission_id },
      })
    } else if (r.lane === 'current' && r.generation) {
      out.push({
        lane: 'current',
        label: `For the current document${r.expiry_date ? ` — expires ${day(r.expiry_date)}` : ''}`,
        target: { kind: 'current', expectedGeneration: r.generation },
      })
    }
  }
  return out.sort((a, b) => (a.lane === b.lane ? 0 : a.lane === 'pending' ? -1 : 1))
}

/** The lane a dialog opens on: the pending renewal when there is one (R9-3), else the current document. */
export const defaultLane = (options: PromiseLaneOption[]): PromiseLaneOption | null => options[0] ?? null

/**
 * HR's one-click "Confirm received" from a collected mark: pre-fills today and the note "via <supervisor>" and targets the SAME lane
 * as the mark (generation compare-and-swap on the current lane, the submission on the pending lane). null when the row holds no
 * collected mark.
 */
export function confirmReceivedInput(row: CopyStatusRow, today: string): RecordHardCopyInput | null {
  if (row.possession !== 'with_supervisor' || row.lane_state !== 'active') return null
  const who = row.collected_by_name?.trim()
  const base = {
    employeeId: row.employee_id, docKey: row.doc_key, action: 'received' as const, receivedOn: today,
    note: who ? `via ${who}` : null, expectedReceiptId: row.hard_receipt_id,
  }
  if (row.lane === 'pending') return row.submission_id ? { ...base, forSubmissionId: row.submission_id } : null
  return row.generation ? { ...base, expectedGeneration: row.generation } : null
}

/** The Keep / Cancel prompt sentence (R8-2): "Promise from the renewal submitted 6 Nov (expiry 1 May 2027); record now says 1 Jun 2027". */
export function mismatchPromptText(i: { submittedAt: string | null; promisedExpiry: string | null; recordExpiry: string | null }): string {
  const when = i.submittedAt ? ` submitted ${day(phtDateOf(i.submittedAt))}` : ''
  const exp = i.promisedExpiry ? ` (expiry ${day(i.promisedExpiry)})` : ''
  const now = i.recordExpiry ? `record now says ${day(i.recordExpiry)}` : 'the record has no expiry date'
  return `Due date from the renewal${when}${exp}; ${now}`
}
