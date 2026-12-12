// lib/doc201/bring-original.ts
//
// The "Bring original" need (plan UI item 4): a document is on file (soft or not) but HR holds no paper original. Pure: turns
// projection rows (doc201_copy_status filter 'hard_missing', see ./copy-status) into the lines the chase list, its PDFs, the CSV
// and the supervisors' checklist print. No Supabase, no React, no clock: `today` is a PHT day key passed in.
//
// What counts as outstanding: an ACTIVE lane (rejected / withdrawn renewals are the HR return-to-guard list, not an errand) with a
// document behind it (record_id or a pending submission) and no HR receipt (the filter guarantees the receipt part). Where a guard has
// both a current and a pending lane for one document the PENDING lane wins: its paper is the one HR will file.

import { DOC201_GRID_SHORT_LABELS, type Doc201GridKey } from '@/lib/doc201/expiry'
import { diffDaysPHT, formatShortDatePHT } from '@/lib/datetime/pht'
import type { CopyListRow, CopyStatusRow, PromiserRole } from '@/lib/doc201/copy-badges'

export type BringOriginalLine = {
  employeeId: string
  guardName: string
  guardCode: string | null
  /** employees.employee_type; null until a loader attaches it (the projection does not carry it) — drives the role tag on the checklist. */
  employeeType: string | null
  detachmentId: string | null
  detachmentName: string | null
  docKey: string
  /** Short grid label ("NBI", "Chest PA") when the key is a grid document, else the catalog label. */
  label: string
  /** 'with_guard': the guard still has to hand it in. 'with_supervisor': a supervisor collected it and has to deliver it to HR. */
  possession: 'with_guard' | 'with_supervisor'
  /** 'none' = nobody promised a date. */
  deadline: 'none' | 'due' | 'overdue'
  /** Promised day (YYYY-MM-DD) for with_guard, null otherwise. */
  dueDate: string | null
  overdueDays: number | null
  promiserRole: PromiserRole | null
  promiserName: string | null
  /** Supervisor holding the paper (with_supervisor only), and since when. */
  heldBy: string | null
  heldSince: string | null
  /** The paper belongs to a renewal still awaiting approval. */
  renewalPending: boolean
  /** Print text: "Bring original", "Bring original — promised 12 Nov", "Bring original — promised 12 Nov, 3d late", "Original with Ana (since 8 Nov) — deliver to HR". */
  text: string
  tone: 'red' | 'amber'
}

const SHORT = DOC201_GRID_SHORT_LABELS as Record<string, string>

function lineText(r: CopyListRow): string {
  if (r.possession === 'with_supervisor') {
    const since = r.collected_on ? ` since ${formatShortDatePHT(r.collected_on)}` : ''
    return `Original with ${r.collected_by_name?.trim() || 'a supervisor'}${since} — deliver to HR`
  }
  if (!r.promised_by) return 'Bring original'
  const base = `Bring original — due ${formatShortDatePHT(r.promised_by)}`
  return r.deadline === 'overdue' && r.overdue_days != null ? `${base}, ${r.overdue_days}d late` : base
}

/** Projection rows -> one line per guard x document, worst first inside a guard (overdue, then unpromised, then promised). */
export function buildBringOriginalLines(rows: CopyListRow[], today: string): BringOriginalLine[] {
  const best = new Map<string, CopyListRow>()
  for (const r of rows) {
    if (r.lane_state !== 'active' || r.hard_receipt_id != null) continue
    if (r.possession === 'with_hr') continue
    if (r.lane === 'current' && !r.record_id) continue          // nothing on file to hold an original of
    const k = `${r.employee_id}:${r.doc_key}`
    const prev = best.get(k)
    if (!prev || (prev.lane === 'current' && r.lane === 'pending')) best.set(k, r)
  }
  const rank = (l: BringOriginalLine) => (l.deadline === 'overdue' ? 0 : l.deadline === 'none' ? 1 : 2)
  const out: BringOriginalLine[] = [...best.values()].map((r) => {
    const supervisor = r.possession === 'with_supervisor'
    // Judge lateness against the page's day when the projection was asked for another one (stale cache), never the clock.
    const lateDays = !supervisor && r.promised_by ? diffDaysPHT(r.promised_by, today) : 0   // days since the promised day
    const late = lateDays > 0
    const deadline = supervisor ? 'none' : r.promised_by ? (late ? 'overdue' : 'due') : 'none'
    return {
      employeeId: r.employee_id, guardName: r.guard_name ?? 'Guard', guardCode: r.guard_code, employeeType: null,
      detachmentId: r.detachment_id, detachmentName: r.detachment_name,
      docKey: r.doc_key, label: SHORT[r.doc_key] ?? r.doc_label ?? r.doc_key,
      possession: supervisor ? 'with_supervisor' : 'with_guard',
      deadline,
      dueDate: supervisor ? null : r.promised_by,
      overdueDays: late ? lateDays : null,
      promiserRole: supervisor ? null : r.promiser_role, promiserName: supervisor ? null : r.promiser_name,
      heldBy: supervisor ? r.collected_by_name : null, heldSince: supervisor ? r.collected_on : null,
      renewalPending: r.lane === 'pending',
      text: lineText({ ...r, deadline, overdue_days: late ? lateDays : null }),
      tone: late ? 'red' : 'amber',
    }
  })
  return out.sort((a, b) =>
    a.guardName.localeCompare(b.guardName) || a.employeeId.localeCompare(b.employeeId) || rank(a) - rank(b) || a.docKey.localeCompare(b.docKey))
}

/** CSV cell for one document's hard copy: "Received 4 Nov", "Promised 12 Nov", "Overdue (12 Nov)", "With Ana", "Missing"; "" when there is no document. */
export function hardCopyCsvLabel(r: Pick<CopyStatusRow, 'hard_receipt_id' | 'hard_received_on' | 'possession' | 'promised_by' | 'deadline' | 'collected_by_name' | 'record_id'>): string {
  if (!r.record_id) return ''
  if (r.hard_receipt_id != null || r.possession === 'with_hr') return r.hard_received_on ? `Received ${formatShortDatePHT(r.hard_received_on)}` : 'Received'
  if (r.possession === 'with_supervisor') return `With ${r.collected_by_name?.trim() || 'supervisor'}`
  if (r.promised_by) return r.deadline === 'overdue' ? `Past due date (${formatShortDatePHT(r.promised_by)})` : `Due ${formatShortDatePHT(r.promised_by)}`
  return 'Missing'
}

/** CSV cell for the soft copy. */
export function softCopyCsvLabel(r: Pick<CopyStatusRow, 'soft_state' | 'record_id'>): string {
  if (!r.record_id) return ''
  switch (r.soft_state) {
    case 'current': return 'Current scan'
    case 'old': return 'Old scan'
    case 'unverified': return 'Scan (unverified)'
    case 'pending': return 'Renewal pending'
    default: return 'Missing'
  }
}
