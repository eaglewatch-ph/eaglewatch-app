// lib/dashboard/anomalies/rules/doc201-rejected-not-resubmitted.ts
//
// Rejected 201 renewal submissions that were never resubmitted. Today
// rejection is fire-and-forget: `rejectRenewal` flips status and stores a
// reason, but nothing tracks whether the guard/supervisor ever came back
// with a corrected scan. 27 submissions sat rejected for days before anyone
// noticed — the scans were still on file and most of the documents were
// valid, so the gap was purely that nobody was watching the Decided tab.
//
// "Never resubmitted" = no LATER doc201_renewal_submissions row exists for
// the same (employee_id, document_type_id) pair — the app's notion of "the
// same document". A resubmission is a brand-new row (only one 'pending' row
// per pair can exist at a time — uq_drs_pending), the rejected row itself is
// never reused. `checkReopenEligibility` (lib/doc201/renewal.ts) asks the same
// question of a single row before letting an admin reopen it; this asks it of
// a whole batch at once, so the shape differs even though the rule does not.
//
// DOC201_REJECTED_RECOVERY_THRESHOLD_DAYS starts equal to
// RENEWAL_AGING_THRESHOLD_DAYS (both 3 days) but is deliberately its own
// constant: one measures how long a reviewer has left a submission sitting,
// the other how long a submitter has left a rejection unanswered. They
// answer to different people and can move apart.

import type { AnomalyRule, AnomalyResult, AnomalyItem, AnomalyCtx } from '../types'
import { diffDaysPHT, phtDateOf, addDaysPHT, phtDayBoundsUtc, formatTimestampDatePHT } from '@/lib/datetime/pht'
import { selectAllInChunks } from '@/lib/supabase/chunked-in'

const KEY = 'doc201-rejected-not-resubmitted'
const LABEL = '201 renewals rejected and never resubmitted'
const DRILL = '/dashboard/admin/anomalies/doc201-rejected-not-resubmitted'
const CLASSIFICATION = 'deployment' as const

/** Days a rejection may sit unanswered before it is worth a reviewer's
 *  attention. See the file header for why this is its own constant rather
 *  than a reuse of RENEWAL_AGING_THRESHOLD_DAYS. */
export const DOC201_REJECTED_RECOVERY_THRESHOLD_DAYS = 3

export type RejectedCandidateRow = {
  id: string
  status: string
  employeeId: string
  documentTypeId: string
  submittedAt: string // ISO timestamp
  decidedAt: string // ISO timestamp
  rejectedReason: string | null
  fullName: string | null
  guardCode: string | null
  documentLabel: string | null
  detachmentName: string | null
}

function pairKey(employeeId: string, documentTypeId: string): string {
  return `${employeeId}::${documentTypeId}`
}

/**
 * `employeeId::documentTypeId` -> latest `submitted_at` across ALL submission
 * statuses for that pair (any status counts as "someone tried again" — this
 * mirrors the unscoped `.gt('submitted_at', ...)` check `reopenRenewal` runs,
 * which does not filter by status either).
 *
 * Callers MUST build `rows` from a fetch that includes the candidate rows
 * themselves (i.e. queried by the same employee_ids) so "no later
 * submission" reduces to "this row IS the max for its pair" in
 * `selectRejectedNotResubmitted` below.
 */
export function latestSubmittedAtByPair(
  rows: { employeeId: string; documentTypeId: string; submittedAt: string }[],
): Map<string, string> {
  const m = new Map<string, string>()
  for (const r of rows) {
    const key = pairKey(r.employeeId, r.documentTypeId)
    const prev = m.get(key)
    if (!prev || r.submittedAt > prev) m.set(key, r.submittedAt)
  }
  return m
}

/**
 * Pure selection: rejected, at least `thresholdDays` days ago, and not
 * superseded by a later submission for the same (employee, document type)
 * pair. Sorted worst (longest-sitting) first.
 */
export function selectRejectedNotResubmitted(
  candidates: RejectedCandidateRow[],
  today: string,
  latestByPair: Map<string, string>,
  thresholdDays: number = DOC201_REJECTED_RECOVERY_THRESHOLD_DAYS,
): (RejectedCandidateRow & { daysSince: number })[] {
  return candidates
    .filter((r) => r.status === 'rejected')
    .map((r) => ({ r, daysSince: diffDaysPHT(phtDateOf(r.decidedAt), today) }))
    .filter(({ daysSince }) => daysSince >= thresholdDays)
    .filter(({ r }) => {
      const max = latestByPair.get(pairKey(r.employeeId, r.documentTypeId))
      // No row found for the pair at all is defensive-only (the real fetch
      // always includes the candidate's own row); either way, no LATER row
      // means eligible.
      return !max || max <= r.submittedAt
    })
    .map(({ r, daysSince }) => ({ ...r, daysSince }))
    .sort((a, b) => b.daysSince - a.daysSince)
}

const EMPTY_OK: AnomalyResult = {
  key: KEY,
  label: LABEL,
  classification: CLASSIFICATION,
  count: 0,
  severity: 'ok',
  items: [],
  drillHref: DRILL,
}
const UNAVAILABLE: AnomalyResult = { ...EMPTY_OK, unavailable: true }

export const doc201RejectedNotResubmittedRule: AnomalyRule = {
  key: KEY,
  label: LABEL,
  classification: CLASSIFICATION,

  async compute({ supabase, today }: AnomalyCtx): Promise<AnomalyResult> {
    try {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const sb: any = supabase

      // DB-level cutoff (rather than only filtering in JS like the sibling
      // pending-aging rule does): a 'rejected' row resubmitted within hours
      // shouldn't compete with a genuinely stale one for the 200-row window
      // below.
      const cutoffDate = addDaysPHT(today, -DOC201_REJECTED_RECOVERY_THRESHOLD_DAYS)
      const cutoffIso = phtDayBoundsUtc(cutoffDate).lteUtc

      const { data, error } = await sb
        .from('doc201_renewal_submissions')
        .select(
          'id, status, employee_id, document_type_id, submitted_at, decided_at, rejected_reason, employees!employee_id(full_name, guard_code), document_types!document_type_id(label), detachments!detachment_id(name)',
        )
        .eq('status', 'rejected') // idx_drs_status_submitted covers (status, submitted_at)
        .lte('decided_at', cutoffIso)
        .order('decided_at', { ascending: true })
        .limit(200)
      if (error) throw error

      const candidates: RejectedCandidateRow[] = ((data ?? []) as any[]).map((r) => ({
        id: r.id as string,
        status: r.status as string,
        employeeId: r.employee_id as string,
        documentTypeId: r.document_type_id as string,
        submittedAt: r.submitted_at as string,
        decidedAt: r.decided_at as string,
        rejectedReason: (r.rejected_reason as string | null) ?? null,
        fullName: r.employees?.full_name ?? null,
        guardCode: r.employees?.guard_code ?? null,
        documentLabel: r.document_types?.label ?? null,
        detachmentName: r.detachments?.name ?? null,
      }))

      if (candidates.length === 0) return EMPTY_OK

      // Batched "does a later submission exist for this pair" check — ONE
      // chunked read keyed by the candidates' employee_ids (never one query
      // per row). selectAllInChunks (not selectInChunks) so a failed chunk
      // throws instead of silently narrowing the result, which here would
      // under-report (a row that WAS resubmitted still shown as open) rather
      // than mask a real one — still wrong, so let the outer catch degrade
      // to UNAVAILABLE instead.
      const employeeIds = Array.from(new Set(candidates.map((c) => c.employeeId)))
      const allForEmployees = await selectAllInChunks<{
        employee_id: string
        document_type_id: string
        submitted_at: string
      }>(employeeIds, (chunk) =>
        sb
          .from('doc201_renewal_submissions')
          .select('employee_id, document_type_id, submitted_at')
          .in('employee_id', chunk),
      )
      const latestByPair = latestSubmittedAtByPair(
        allForEmployees.map((r) => ({
          employeeId: r.employee_id,
          documentTypeId: r.document_type_id,
          submittedAt: r.submitted_at,
        })),
      )

      const rows = selectRejectedNotResubmitted(candidates, today, latestByPair)
      if (rows.length === 0) return EMPTY_OK

      const items: AnomalyItem[] = rows.map((r) => ({
        id: r.id,
        name: `${r.guardCode ? `${r.guardCode} · ` : ''}${r.fullName ?? '(unknown)'} — ${r.documentLabel ?? 'document'}`,
        subText: `rejected ${r.daysSince}d ago (${formatTimestampDatePHT(r.decidedAt, { month: 'short' })})${
          r.detachmentName ? ` · ${r.detachmentName}` : ''
        }${r.rejectedReason ? ` · "${r.rejectedReason}"` : ''}`,
        href: `/dashboard/admin/deployment/expiring-files?tab=renewals&remp=${r.employeeId}`,
        severity: r.daysSince > DOC201_REJECTED_RECOVERY_THRESHOLD_DAYS * 4 ? 'danger' : 'warn',
      }))

      return {
        ...EMPTY_OK,
        count: items.length,
        severity: 'warn',
        items,
        subtitle: `rejected ${DOC201_REJECTED_RECOVERY_THRESHOLD_DAYS}+ days ago, no resubmission on file — recoverable via Reopen`,
      }
    } catch (e) {
      console.error('[anomalies] doc201-rejected-not-resubmitted failed', e)
      return UNAVAILABLE
    }
  },
}
