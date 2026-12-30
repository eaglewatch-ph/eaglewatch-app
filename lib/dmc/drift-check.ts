// lib/dmc/drift-check.ts
// The one snapshot-vs-current check. Called by checkDmcDrift (the on-demand
// drawer, user session) and by the dmc-drift-sweep cron (service role).
//
// Two implementations of this comparison would eventually disagree, and then
// neither answer would be worth anything — the whole feature is a trust claim
// about whether a signed chart still matches the database.
//
// Reads only. THROWS on a transient database error so callers can tell a
// structural refusal ("this chart can never be checked") apart from a hiccup
// ("try again"). Collapsing those two would make a dropped connection look
// like a permanently unverifiable chart.
import { buildDmcProps } from './render'
import { buildDriftReport } from './drift'
import { fromDmcSnapshot } from './snapshot'
import type { DriftReport, DriftSnapshotRow } from './drift'

export type DmcDriftCheck = {
  report: DriftReport
  /** When the snapshot was captured (the chart's generate/regenerate time). */
  snapshotAt: string | null
  /** Non-null once a client has signed — drift after this point is the case
   *  that actually matters, so the UI escalates its wording. */
  signedAt: string | null
}

export type DriftCheckOutcome =
  | { kind: 'checked'; check: DmcDriftCheck }
  | { kind: 'not_verifiable'; reason: string }
  | { kind: 'missing'; reason: string }

/* eslint-disable @typescript-eslint/no-explicit-any */
export async function runDmcDriftCheck(sb: any, documentId: string): Promise<DriftCheckOutcome> {
  const { data: doc, error: docErr } = await sb
    .from('dmc_documents')
    .select('detachment_id, period_code, period_type, period_start, period_end, prepared_by_name, reviewed_by_name, signed_at, render_props, clients(name)')
    .eq('id', documentId)
    .maybeSingle()
  if (docErr) throw new Error(docErr.message)
  if (!doc) return { kind: 'missing', reason: 'Document not found' }

  if (doc.period_type === 'beyond_12h')
    return {
      kind: 'not_verifiable',
      reason: 'The beyond-12h supplement carries no line-item snapshot to compare.',
    }

  const { data: snapRows, error: snapErr } = await sb
    .from('dmc_line_items')
    .select('guard_id, guard_code, last_name, first_name, mi, shift, total, by_date, created_at')
    .eq('dmc_document_id', documentId)
    .order('last_name')
  if (snapErr) throw new Error(snapErr.message)

  if (!snapRows || snapRows.length === 0)
    return {
      kind: 'not_verifiable',
      reason: 'No line-item snapshot was captured for this chart, so there is nothing to compare against.',
    }

  // Every row this app writes carries a guard_id (`toLineItems` maps it from a
  // required field); the column is merely nullable. Refuse rather than diff a
  // subset — a partial comparison would report "in sync" for a chart we only
  // half-checked, which is worse than no answer.
  if ((snapRows as Array<{ guard_id: string | null }>).some((r) => r.guard_id == null))
    return {
      kind: 'not_verifiable',
      reason: 'The snapshot has rows with no guard on them — cannot compare reliably.',
    }

  const { aggregate } = await buildDmcProps(sb, {
    detachmentId: doc.detachment_id,
    clientName: doc.clients?.name ?? '',
    periodCode: doc.period_code,
    periodStart: doc.period_start,
    periodEnd: doc.period_end,
    periodType: doc.period_type,
    preparedBy: doc.prepared_by_name ?? '',
    reviewedBy: doc.reviewed_by_name ?? '',
    approvedBy: '',
  })

  // The line items hold no per-date shift; the frozen chart does (older ones saved none).
  const frozenShifts = new Map(fromDmcSnapshot(doc.render_props)?.guards.map((g) => [g.guardId, g.shiftByDate]))
  const snapshot = (snapRows as DriftSnapshotRow[]).map((r) => ({ ...r, shift_by_date: frozenShifts.get(r.guard_id) }))

  return {
    kind: 'checked',
    check: {
      report: buildDriftReport(snapshot, aggregate),
      snapshotAt: (snapRows as Array<{ created_at: string | null }>)[0]?.created_at ?? null,
      signedAt: doc.signed_at ?? null,
    },
  }
}
