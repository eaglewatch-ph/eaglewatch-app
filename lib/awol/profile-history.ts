// lib/awol/profile-history.ts
// Pure raw-row → presentational model mapper for the employee-profile AWOL
// history block (PR9). Row shapes mirror the widened select in the profile
// page.tsx AWOL branch. Bounce detection reuses lib/awol/returned-queue.ts so
// the profile can never drift from the Deployment tabs / anomalies.
import {
  latestSentNotice,
  needsFollowUp,
  type QueueNotice,
  type ResolutionState,
} from '@/lib/awol/returned-queue'

export type RawRemail = {
  id: string
  batch_id: string | null
  requested_at: string | null
  remailed_at: string | null
  registry_receipt_no: string | null
  pdf_path: string | null
  address_snapshot: string | null
}

export type RawNotice = {
  sequence: number
  date_sent: string | null
  registry_receipt_no: string | null
  delivery_status: string | null
  pdf_path: string | null
  proof_path: string | null
  address_snapshot: string | null
  returned_at: string | null
  returned_reason: string | null
  returned_resolution: string | null
  resolution_note: string | null
  resolved_at: string | null
  resolved_by: string | null
  awol_notice_remails: RawRemail[] | null
}

export type RawCase = {
  id: string
  current_notice_sequence: number
  reason: string | null
  reason_clause: string | null
  last_duty_date: string | null
  ao_control_no: string | null
  detection_reason: string | null
  hold_state: string | null
  confirmed_at: string | null
  closed_at: string | null
  closing_movement_id: string | null
  outcome: string | null
  created_at: string
  awol_notices: RawNotice[] | null
}

export type NoticeCycle = {
  id: string
  requestedAt: string | null
  remailedAt: string | null // null = queued / in-flight
  registryReceiptNo: string | null
  pdfPath: string | null
  addressSnapshot: string | null
}

export type NoticeHistory = {
  sequence: number
  dateSent: string | null
  registryReceiptNo: string | null
  deliveryStatus: string | null // rendered literally (e2e invariant)
  pdfPath: string | null
  proofPath: string | null
  addressSnapshot: string | null
  returnedAt: string | null
  returnedReason: string | null
  resolution: ResolutionState | null
  resolutionNote: string | null
  resolvedAt: string | null
  resolvedBy: string | null // uuid; name resolved in the component layer
  cycles: NoticeCycle[]
}

export type CaseHistory = {
  id: string
  isOpen: boolean
  statusLabel: string
  outcome: string | null
  closingMovementId: string | null
  confirmedAt: string | null
  closedAt: string | null
  openedAt: string
  lastDutyDate: string | null
  aoControlNo: string | null
  reasonLabel: string | null
  detectionReason: string | null
  currentSequence: number
  notices: NoticeHistory[]
  bounced: boolean
  /** Linked discipline (IAS) record, populated page-side (PR11). */
  linkedIas?: { id: string; blotterCaseNo: string } | null
}

const ORDINAL = ['', '1st', '2nd', '3rd', '4th']
const REASON_LABEL: Record<string, string> = {
  sick_leave: 'Sick leave',
  emergency_leave: 'Emergency leave',
  plain: 'Plain',
}

export function noticeOrdinal(seq: number): string {
  return ORDINAL[seq] ?? String(seq)
}

export function reasonLabel(c: { reason: string | null; reason_clause: string | null }): string | null {
  if (c.reason_clause) return c.reason_clause
  if (!c.reason) return null
  return REASON_LABEL[c.reason] ?? c.reason.replace(/_/g, ' ')
}

export function caseStatusLabel(c: {
  closed_at: string | null
  outcome: string | null
  hold_state: string | null
  confirmed_at: string | null
  current_notice_sequence: number
}): string {
  if (c.closed_at) return `Closed — ${c.outcome ?? 'resolved'}`
  if (c.hold_state && c.hold_state !== 'eligible') return `Open — ${c.hold_state.replace(/_/g, ' ')}`
  if (c.confirmed_at)
    return c.current_notice_sequence > 0
      ? `Open — notice ${noticeOrdinal(c.current_notice_sequence)} sent`
      : 'Open — confirmed'
  return 'Open — unverified'
}

// Chronological: order by the request timestamp (a re-mail is requested, then
// mailed), falling back to remailed_at, nulls last. An in-flight cycle (no
// remailed_at) is usually the most recent request → naturally lands last.
function sortCycles(a: RawRemail, b: RawRemail): number {
  const ak = a.requested_at ?? a.remailed_at ?? ''
  const bk = b.requested_at ?? b.remailed_at ?? ''
  if (ak && bk) return ak < bk ? -1 : ak > bk ? 1 : 0
  if (ak) return -1
  if (bk) return 1
  return 0
}

function mapNotice(n: RawNotice): NoticeHistory {
  const cycles: NoticeCycle[] = (n.awol_notice_remails ?? [])
    .slice()
    .sort(sortCycles)
    .map((r) => ({
      id: r.id,
      requestedAt: r.requested_at,
      remailedAt: r.remailed_at,
      registryReceiptNo: r.registry_receipt_no,
      pdfPath: r.pdf_path,
      addressSnapshot: r.address_snapshot,
    }))
  return {
    sequence: n.sequence,
    dateSent: n.date_sent,
    registryReceiptNo: n.registry_receipt_no,
    deliveryStatus: n.delivery_status,
    pdfPath: n.pdf_path,
    proofPath: n.proof_path,
    addressSnapshot: n.address_snapshot,
    returnedAt: n.returned_at,
    returnedReason: n.returned_reason,
    resolution: (n.returned_resolution as ResolutionState | null) ?? null,
    resolutionNote: n.resolution_note,
    resolvedAt: n.resolved_at,
    resolvedBy: n.resolved_by,
    cycles,
  }
}

// Matches AwolCasesTab's prior caseBounced exactly (id keyed on sequence).
function caseBounced(c: RawCase): boolean {
  if (c.closed_at) return false
  const q: QueueNotice[] = (c.awol_notices ?? []).map((n) => ({
    id: String(n.sequence),
    sequence: n.sequence,
    dateSent: n.date_sent,
    deliveryStatus: n.delivery_status,
    returnedResolution: (n.returned_resolution as ResolutionState | null) ?? null,
    returnedAt: n.returned_at ?? null,
  }))
  return needsFollowUp(q, null) !== null || latestSentNotice(q)?.returnedResolution === 'acknowledged'
}

export function buildCaseHistory(c: RawCase): CaseHistory {
  const notices = (c.awol_notices ?? [])
    .slice()
    .sort((a, b) => a.sequence - b.sequence)
    .map(mapNotice)
  return {
    id: c.id,
    isOpen: !c.closed_at,
    statusLabel: caseStatusLabel(c),
    outcome: c.outcome,
    closingMovementId: c.closing_movement_id,
    confirmedAt: c.confirmed_at,
    closedAt: c.closed_at,
    openedAt: c.created_at,
    lastDutyDate: c.last_duty_date,
    aoControlNo: c.ao_control_no,
    reasonLabel: reasonLabel(c),
    detectionReason: c.detection_reason,
    currentSequence: c.current_notice_sequence,
    notices,
    bounced: caseBounced(c),
  }
}

export function buildAllCaseHistories(cases: RawCase[]): CaseHistory[] {
  return (cases ?? []).map(buildCaseHistory)
}

/** Distinct non-null resolver UUIDs across all notices — for the profile's
 *  batched profiles-name lookup. */
export function collectResolverIds(cases: RawCase[]): string[] {
  const ids = new Set<string>()
  for (const c of cases ?? [])
    for (const n of c.awol_notices ?? []) if (n.resolved_by) ids.add(n.resolved_by)
  return [...ids]
}

/** True when the guard's OPEN case has an unresolved bounce — feeds the header
 *  "letter returned" marker. */
export function anyOpenCaseBounced(cases: RawCase[]): boolean {
  return buildAllCaseHistories(cases).some((h) => h.isOpen && h.bounced)
}
