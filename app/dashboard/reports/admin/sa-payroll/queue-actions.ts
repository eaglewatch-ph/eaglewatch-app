'use server'

// app/dashboard/reports/admin/sa-payroll/queue-actions.ts
//
// Write actions the SA Payroll Approval QUEUE dispatches: inline single-row
// transitions, bulk approve/deny, and the per-row "nudge the SA" button. The
// per-DMC detail page keeps its own actions.ts — these are the list-level
// entry points.
//
// Every export re-gates. A server action compiles to its own POST endpoint with
// a stable id, so the page's role check gates the page render and nothing else
// (CLAUDE.md hard rule). Two gates live here:
//   - decisionGate() — approve / deny / send back / the select-all recount. Admin with reports-admin edit
//     (requireAdminSectionEdit), never on their own DMC, and the write goes
//     through the service role: since 20260930170000 no signed-in session can
//     change a DMC. Owner decision 2026-09-30 — supervisors are NOT reviewers,
//     because every SA account carries the supervisor role.
//   - reviewGate() — nudges: the same admin + reports-admin
//     edit rule (owner decision 2026-10-01; the supervisor role is no elevation).

import { createClient } from '@/lib/supabase/server'
import { requireAdminSectionEdit } from '@/lib/admin-rbac/require'
import { createAdminClient, hasAdminClient } from '@/lib/supabase/admin'
import {
  ADMIN_ONLY_REVIEW_LABEL, OWN_DMC_ERROR, STALE_DMC_ERROR, APPROVE_RACE_ERROR, UNSUBMITTED_DMC_ERROR,
  isOwnDmc, partitionOwnDmcIds, dmcQueueStatus, casOnReadState,
} from '@/lib/sa-payroll/review-authority'
import { loadOwnEmployeeIds, OWN_LOOKUP_ERROR } from '@/lib/sa-payroll/own-employees'
import { verifyBeforeApprove, gateApproval, type VerifiedLedger } from '@/lib/sa-payroll/approval-check'
import { gateDayReviews, type DayGate } from '@/lib/sa-payroll/day-review-gate'
import { gate as rateGate, rateLimitError } from '@/lib/rate-limit/wrap'
import { todayPHT } from '@/lib/datetime/pht'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { logAuditEvent, AUDIT_ACTIONS } from '@/lib/audit-log'
import {
  applySaPayrollFilter,
  parseSaPayrollFilter,
  type SaPayrollFilter,
} from '@/lib/sa-payroll/queue'
import {
  loadTodaysNudgeKeys,
  sendUnsubmittedNudge,
  type NudgePeriod,
} from '@/lib/sa-payroll/unsubmitted-nudge'
import { readSaPeriods } from '@/lib/sa-payroll/periods'
import { readFailed } from '@/lib/sa-payroll/read-failed'
import { readFirstSoundoffDates } from '@/lib/sa-payroll/roster'
import { computeObligations, owedBySa, type DmcEvidence } from '@/lib/sa-payroll/obligations'
import { selectLookbackPeriods, toNudgePeriod } from '@/lib/sa-payroll/unsubmitted-digest'
import { saLedgerPairKey } from '@/lib/sa-payroll/ledger-batch'
import { openDutyCountsForPairs } from '@/lib/sa-payroll/open-duty-counts'
import { NUDGE_TEXT } from '@/lib/sa-payroll/nudge-outcome'
import { loadOneEmployeePii } from '@/lib/employees/pii-lookup'
import { APPROVE_BATCH, type ApproveRun } from '@/lib/sa-payroll/bulk-approve'
import { VIEW } from './queue-loader'
import type { BulkResult, BulkSelection } from '@/components/admin/queue-page/bulk-selection'

/** Bulk UPDATEs go out in chunks so a 200-row period can't push a 200-UUID
 *  `.in()` list past the URL limit Vercel silently truncates. */
const UPDATE_CHUNK = 50
/** Bulk approve writes one guarded UPDATE per DMC; this many run at once. The same
 *  bound applies to the gate loop's per-row audit writes. */
const APPROVE_PARALLELISM = 10

type Gate =
  | { ok: true; supabase: Awaited<ReturnType<typeof createClient>>; userId: string }
  | { ok: false; error: string }

async function reviewGate(): Promise<Gate> {
  // Admin-only (owner decision 2026-10-01): nudges sit behind the same rule as the
  // decisions — admin + reports-admin edit. The supervisor role is NOT an elevation
  // (every SA account carries it).
  const gate = await requireAdminSectionEdit('reports-admin', ADMIN_ONLY_REVIEW_LABEL)
  if (!gate.ok) return { ok: false, error: gate.error }
  return { ok: true, supabase: await createClient(), userId: gate.access.userId }
}

/* eslint-disable @typescript-eslint/no-explicit-any */

type DecisionGate =
  | { ok: true; supabase: Awaited<ReturnType<typeof createClient>>; writer: any; userId: string; ownEmployeeIds: Set<string> }
  | { ok: false; error: string }

/** Approve / deny / send back (owner decision 2026-09-30): an admin with
 *  reports-admin edit, never on their own DMC. Same admin + edit rule as
 *  reviewGate(), plus the own-DMC refusal and the service-role writer. Since
 *  20260930170000 no session can change a DMC, so the write goes through
 *  `writer` (service role) and THIS gate is the enforcement. */
async function decisionGate(): Promise<DecisionGate> {
  const gate = await requireAdminSectionEdit('reports-admin', ADMIN_ONLY_REVIEW_LABEL)
  if (!gate.ok) return { ok: false, error: gate.error }
  if (!hasAdminClient()) return { ok: false, error: 'Reviewing is unavailable right now — try again later.' }
  const supabase = await createClient()
  const writer = createAdminClient()
  // Fail CLOSED: "never their own" needs every record this user is (primary +
  // aliases), read past RLS. An unknown set decides nothing.
  const own = await loadOwnEmployeeIds(writer, gate.access.userId)
  if (!own.ok) return { ok: false, error: OWN_LOOKUP_ERROR }
  return { ok: true, supabase, writer, userId: gate.access.userId, ownEmployeeIds: own.ids }
}

// ── Single-row transition ───────────────────────────────────────────────────

/** Queue-status targets the inline pill offers. `draft` = send back to the SA. */
export type SaPayrollTarget = 'approved' | 'denied' | 'draft'

/**
 * Apply one decision from the list. Mirrors the detail page's
 * reviewSAPayroll / sendBackSAPayroll writes exactly (same columns, same
 * revalidations) rather than calling them, so this file's own gate is the
 * authority the authz linter can see.
 *
 * Denying requires a reason: the reviewer note is the ONLY explanation the SA
 * ever sees, and a bare "Denied" banner with no note is what generates the
 * follow-up phone call.
 */
export async function transitionSaPayrollDmc(
  dmcId: string,
  from: string,
  to: SaPayrollTarget,
  reason?: string,
): Promise<{ ok: true } | { ok: false; error: string }> {
  const g = await decisionGate()
  if (!g.ok) return g

  const rl = await rateGate('sa_payroll_decision', g.userId, { userId: g.userId, resourceType: 'sa_payroll_dmcs', resourceId: dmcId })
  if (!rl.allowed) return { ok: false, error: rateLimitError(rl, 'sa_payroll_decision').message }

  const notes = (reason ?? '').trim() || null

  if (to === 'denied' && !notes) {
    return { ok: false, error: 'A reason is required when denying a DMC — the SA only sees your note.' }
  }
  if (from === to) return { ok: false, error: 'That DMC is already in that state.' }

  const { data: row, error: readErr } = await (g.supabase as any)
    .from('sa_payroll_dmcs').select('sa_id, review_status, submitted_at').eq('id', dmcId).maybeSingle()
  if (readErr) return { ok: false, error: 'Could not load this DMC — try again.' }
  if (!row) return { ok: false, error: 'DMC not found.' }
  if (isOwnDmc(g.ownEmployeeIds, row.sa_id)) return { ok: false, error: OWN_DMC_ERROR }
  // `from` is client-supplied: the row's ACTUAL state must match it (the same
  // derivation as the queue view's queue_status), or the pill the admin clicked
  // is stale.
  if (dmcQueueStatus(row) !== from) return { ok: false, error: STALE_DMC_ERROR }
  // A never-submitted draft has no computed hours, so there is nothing to
  // approve — approving one would stamp a 0-hour DMC as payable.
  if (to !== 'draft' && !row.submitted_at) return { ok: false, error: UNSUBMITTED_DMC_ERROR }

  // Approve only on inputs proven unchanged since Submit (spec PR 1).
  let approvedFingerprint: string | null = null
  let approvedRev: number | null = null
  if (to === 'approved') {
    const ledgers = new Map<string, VerifiedLedger>()
    const gated = await gateApproval(await verifyBeforeApprove(g.writer, [dmcId], ledgers), dmcId, 'queue')
    if (!gated.ok) return { ok: false, error: gated.message }
    const days = await gateDayReviews(g.writer, { dmcId, approverUserId: g.userId, ledger: ledgers.get(dmcId), source: 'queue' })
    if (!days.ok) return { ok: false, error: days.message }
    approvedFingerprint = gated.fingerprint
    approvedRev = days.rev
  }

  const patch = to === 'draft'
    ? {
        review_status: 'pending',
        reviewer_id: g.userId,
        reviewed_at: new Date().toISOString(),
        reviewer_notes: notes,
        submitted_at: null,
        // Back to draft: reset the stale submit-computed totals (NOT NULL DEFAULT 0).
        total_mcdo_hours: 0,
        total_operation_hours: 0,
        total_admin_hours: 0,
        approved_fingerprint: null,
      }
    : {
        review_status: to,
        reviewer_id: g.userId,
        reviewed_at: new Date().toISOString(),
        reviewer_notes: notes,
        approved_fingerprint: approvedFingerprint,
      }

  // Compare-and-set on the state just read: a send-back, another reviewer or
  // the SA's own re-submit between the read and this write must not be overwritten.
  let q = casOnReadState(g.writer.from('sa_payroll_dmcs').update(patch).eq('id', dmcId), row)
  // ABA guard: a withdraw + re-submit between the check and this write must have
  // re-submitted the SAME inputs, or nothing is approved.
  if (approvedFingerprint) q = q.eq('source_fingerprint', approvedFingerprint)
  // Serialises with tick/untick (spec 2.1a): a tick change since the day check bumped day_review_rev, so this matches 0 rows.
  if (approvedRev !== null) q = q.eq('day_review_rev', approvedRev)
  const { data: done, error } = await q.select('id')
  if (error) return { ok: false, error: 'Could not save the decision — try again.' }
  if (!done || done.length === 0) return { ok: false, error: approvedRev !== null ? APPROVE_RACE_ERROR : STALE_DMC_ERROR }

  // No revalidatePath: SaPayrollClient router.refresh()es on ok (one render per click).
  return { ok: true }
}

// ── Bulk review ────────────────────────────────────────────────────────────

/** Resolve a bulk selection to concrete DMC ids that are ACTUALLY pending.
 *
 *  The pending filter is applied server-side for both modes, not just as a
 *  convenience: in filter-mode the shell hands over "everything matching", and
 *  the queue's filters span all four sections — without this a "select all
 *  matching → Approve" would approve every draft and re-decide every settled
 *  DMC in the filtered set. */
async function resolvePendingIds(
  supabase: any,
  selection: BulkSelection,
): Promise<{ ids: string[]; skipped: { id: string; reason: string }[] }> {
  if (selection.mode === 'ids') {
    if (selection.ids.length === 0) return { ids: [], skipped: [] }
    // Chunked: a 100+ UUID `.in()` list is silently truncated by the URL limit.
    const rows: { id: string; queue_status: string }[] = []
    for (let i = 0; i < selection.ids.length; i += UPDATE_CHUNK) {
      const chunk = selection.ids.slice(i, i + UPDATE_CHUNK)
      rows.push(...await fetchAllRows<{ id: string; queue_status: string }>(() =>
        supabase.from(VIEW).select('id, queue_status').in('id', chunk)))
    }
    const pending = new Set(rows.filter((r) => r.queue_status === 'pending').map((r) => r.id))
    return {
      ids: selection.ids.filter((id) => pending.has(id)),
      skipped: selection.ids
        .filter((id) => !pending.has(id))
        .map((id) => ({ id, reason: 'Not awaiting review' })),
    }
  }

  const filter = parseSaPayrollFilter(selection.filter as Record<string, string | undefined>)
  const excluded = new Set(selection.excludedIds)
  const rows = await fetchAllRows<{ id: string }>(() =>
    applySaPayrollFilter(
      supabase.from(VIEW).select('id').eq('queue_status', 'pending'),
      filter,
      todayPHT(),
    ))
  return { ids: rows.map((r) => r.id).filter((id) => !excluded.has(id)), skipped: [] }
}

type ResolvedDecidable =
  | { ok: true; ids: string[]; skipped: { id: string; reason: string }[]; ownSkipped: { id: string; reason: string }[] }
  | { ok: false; error: string }

/** The selection's pending DMCs minus the admin's own — what a decision would
 *  actually touch. Shared by bulkReviewSaPayrollDmcs and resolveSaPayrollApproveIds
 *  so the "never your own pay" rule has ONE implementation. `skipped` already
 *  contains `ownSkipped`. Reads only. */
async function resolveDecidableIds(
  g: Extract<DecisionGate, { ok: true }>,
  selection: BulkSelection,
): Promise<ResolvedDecidable> {
  const { ids: pendingIds, skipped } = await resolvePendingIds(g.supabase, selection)
  let ownIds = new Set<string>()
  if (g.ownEmployeeIds.size > 0) {
    // Service role: RLS must not be able to hide one of the admin's own rows.
    const { data: own, error: ownErr } = await g.writer
      .from('sa_payroll_dmcs').select('id').in('sa_id', [...g.ownEmployeeIds])
    // Fail closed: an unknown own-row set would send the admin's own DMC into
    // the write. Nothing is decided rather than deciding one's own pay.
    if (ownErr) return { ok: false, error: 'Could not check which DMCs are your own — try again.' }
    ownIds = new Set(((own ?? []) as { id: string }[]).map((r) => r.id))
  }
  const { allowed: ids, skipped: ownSkipped } = partitionOwnDmcIds(pendingIds, ownIds)
  return { ok: true, ids, skipped: [...skipped, ...ownSkipped], ownSkipped }
}

/** Audit metadata for one batch of a client-driven approve run. All-or-nothing:
 *  the object arrives from the browser, so anything malformed is dropped rather
 *  than written into the audit log. */
function cleanRunMeta(run: unknown): Partial<ApproveRun> {
  if (!run || typeof run !== 'object') return {}
  const { batchIndex, batchCount, runId, selectionMode } = run as Record<string, unknown>
  if (
    typeof batchIndex !== 'number' || !Number.isInteger(batchIndex) || batchIndex < 0 ||
    typeof batchCount !== 'number' || !Number.isInteger(batchCount) || batchCount < 1 || batchCount > 10_000 ||
    batchIndex >= batchCount ||
    typeof runId !== 'string' || runId.length === 0 || runId.length > 64 ||
    (selectionMode !== undefined && selectionMode !== 'ids' && selectionMode !== 'filter')
  ) return {}
  return { batchIndex, batchCount, runId, ...(selectionMode !== undefined ? { selectionMode } : {}) }
}

/**
 * Resolve a bulk-Approve selection to the concrete ids a decision would touch
 * (pending, not the admin's own) so the CLIENT can drive the approve as batches of
 * <= APPROVE_BATCH. Writes nothing and takes no rate-gate token — the batch calls
 * each spend one. The id list flows server → client only; every request the
 * client then sends carries <= APPROVE_BATCH ids, so "select all N matching" never
 * serialises N ids into a request body.
 */
export async function resolveSaPayrollApproveIds(
  selection: BulkSelection,
): Promise<
  | { ok: true; ids: string[]; skipped: { id: string; reason: string }[] }
  | { ok: false; error: string }
> {
  const g = await decisionGate()
  if (!g.ok) return { ok: false, error: g.error }
  const r = await resolveDecidableIds(g, selection)
  if (!r.ok) return r
  return { ok: true, ids: r.ids, skipped: r.skipped }
}

/**
 * Approve or deny every pending DMC in the selection. Returns a BulkResult so
 * the shell's result panel can report "N applied, M skipped" instead of a
 * silent success — a mixed selection is the normal case here.
 */
export async function bulkReviewSaPayrollDmcs(
  selection: BulkSelection,
  decision: 'approved' | 'denied',
  reason?: string,
  /** Approve only: which batch of a client-driven run this call is (audit metadata). */
  run?: ApproveRun,
): Promise<BulkResult> {
  const g = await decisionGate()
  if (!g.ok) return { ok: false, error: g.error }

  // One consumption per bulk call — see the limit's comment. A client-driven Approve of
  // N rows spends ceil(N/60) (one per <= 60-id batch call); the 300/3600s budget covers it.
  const rl = await rateGate('sa_payroll_decision', g.userId, { userId: g.userId, resourceType: 'sa_payroll_dmcs', metadata: { bulk: true, decision } })
  if (!rl.allowed) return { ok: false, error: rateLimitError(rl, 'sa_payroll_decision').message }

  const notes = (reason ?? '').trim() || null
  if (decision === 'denied' && !notes) {
    return { ok: false, error: 'A reason is required when denying — the SA only sees your note.' }
  }

  const resolved = await resolveDecidableIds(g, selection)
  if (!resolved.ok) return { ok: false, error: resolved.error }
  const { ids, ownSkipped } = resolved
  // `href` (day-review blocks) sends the admin to the DMC's detail page from the result dialog.
  const skipped: { id: string; reason: string; href?: string }[] = resolved.skipped
  if (ids.length === 0) {
    return { ok: true, applied: 0, skipped: skipped.length > 0 ? skipped : [{ id: '—', reason: 'Nothing in the selection is awaiting review.' }] }
  }

  if (decision === 'approved') {
    // Fail-closed backstop (ids- AND filter-mode: it binds the RESOLVED set): the
    // client batches an approve into <= APPROVE_BATCH-id calls via
    // resolveSaPayrollApproveIds, so a bigger set here is a stale or hand-rolled
    // caller. Refused BEFORE any verification or write.
    if (ids.length > APPROVE_BATCH) {
      return { ok: false, error: `Too many rows (${ids.length}). Refine the filter to ≤ ${APPROVE_BATCH}.` }
    }
    const ledgers = new Map<string, VerifiedLedger>()
    const verdicts = await verifyBeforeApprove(g.writer, ids, ledgers)
    // gateApproval audits every blocked row; gateDayReviews audits the day blocks. Both bounded like the UPDATEs.
    // A DISCRIMINATED UNION, not `days: DayGate | null`: a day result exists exactly when the input gate passed, and the
    // type says so, so `days.rev` can only be read on a branch where `days` is a passed DayGate. An absent day result cannot reach approvable.
    type InputGate = Awaited<ReturnType<typeof gateApproval>>
    type BulkGate =
      | { id: string; stage: 'input'; gated: Extract<InputGate, { ok: false }> }
      | { id: string; stage: 'days'; gated: Extract<InputGate, { ok: true }>; days: DayGate }
    const gates: BulkGate[] = []
    for (let i = 0; i < ids.length; i += APPROVE_PARALLELISM) {
      gates.push(...await Promise.all(ids.slice(i, i + APPROVE_PARALLELISM).map(async (id): Promise<BulkGate> => {
        const gated = await gateApproval(verdicts, id, 'bulk')
        if (!gated.ok) return { id, stage: 'input', gated }
        const days = await gateDayReviews(g.writer, { dmcId: id, approverUserId: g.userId, ledger: ledgers.get(id), source: 'bulk' })
        return { id, stage: 'days', gated, days }
      })))
    }
    const approvable: { id: string; fingerprint: string; rev: number }[] = []
    // `blocked` = refused by the input re-check (changed, legacy or unverifiable); `blockedChanged` = only those whose inputs changed since
    // Submit; `blockedDays` = refused because a day is not ticked / stale / unverifiable. Audit keys are permanent: keep them distinct.
    let blocked = 0
    let blockedChanged = 0
    let blockedDays = 0
    for (const entry of gates) {
      if (entry.stage === 'input') {
        blocked++
        if (entry.gated.verdict.kind === 'changed') blockedChanged++
        skipped.push({ id: entry.id, reason: entry.gated.skipReason })
      } else if (!entry.days.ok) {
        blockedDays++
        skipped.push({ id: entry.id, reason: entry.days.skipReason, href: entry.days.href })
      } else {
        approvable.push({ id: entry.id, fingerprint: entry.gated.fingerprint, rev: entry.days.rev })   // only a passed DayGate reaches here (narrowed by the union)
      }
    }
    // One UPDATE per DMC: each carries its own approved_fingerprint and
    // source_fingerprint guard. Bounded parallelism keeps a 60-row approve quick.
    let approvedCount = 0
    const approveFailures: { id: string; reason: string }[] = []
    const reviewedAt = new Date().toISOString()
    for (let i = 0; i < approvable.length; i += APPROVE_PARALLELISM) {
      await Promise.all(approvable.slice(i, i + APPROVE_PARALLELISM).map(async ({ id, fingerprint, rev }) => {
        const { data: done, error } = await g.writer
          .from('sa_payroll_dmcs')
          .update({ review_status: 'approved', reviewer_id: g.userId, reviewed_at: reviewedAt, reviewer_notes: notes, approved_fingerprint: fingerprint })
          .eq('id', id)
          .eq('review_status', 'pending')
          .not('submitted_at', 'is', null)
          .eq('source_fingerprint', fingerprint)
          .eq('day_review_rev', rev)          // serialises with tick/untick (spec 2.1a): a tick change since this DMC's day check -> 0 rows
          .select('id')
        if (error) approveFailures.push({ id, reason: 'Could not save — try again.' })
        else if (!done || done.length === 0) approveFailures.push({ id, reason: APPROVE_RACE_ERROR })
        else approvedCount++
      }))
    }
    await logAuditEvent({
      action: AUDIT_ACTIONS.sa_payroll.bulk_reviewed,
      resourceType: 'sa_payroll_dmcs',
      resourceId: ids[0],
      metadata: { decision, requested: ids.length, applied: approvedCount, mode: selection.mode, skippedOwn: ownSkipped.length, blocked, blockedChanged, blockedDays, ...cleanRunMeta(run) },
    })
    // No revalidatePath: SaPayrollClient router.refresh()es on ok (one render per click).
    return { ok: true, applied: approvedCount, skipped: [...skipped, ...approveFailures] }
  }

  const patch = {
    review_status: decision,
    reviewer_id: g.userId,
    reviewed_at: new Date().toISOString(),
    reviewer_notes: notes,
    approved_fingerprint: null,
  }

  let applied = 0
  const failures: { id: string; reason: string }[] = []
  for (let i = 0; i < ids.length; i += UPDATE_CHUNK) {
    const chunk = ids.slice(i, i + UPDATE_CHUNK)
    const { data: done, error } = await g.writer
      .from('sa_payroll_dmcs')
      .update(patch)
      .in('id', chunk)
      // Re-assert pending at write time: the resolve above and this UPDATE are
      // separate statements, so a send-back (or another reviewer) in between
      // would otherwise be silently overwritten.
      .eq('review_status', 'pending')
      .not('submitted_at', 'is', null)
      .select('id')
    if (error) {
      for (const id of chunk) failures.push({ id, reason: 'Could not save — try again.' })
    } else {
      const doneIds = new Set(((done ?? []) as { id: string }[]).map((r) => r.id))
      applied += doneIds.size
      for (const id of chunk) if (!doneIds.has(id)) failures.push({ id, reason: STALE_DMC_ERROR })
    }
  }

  await logAuditEvent({
    action: AUDIT_ACTIONS.sa_payroll.bulk_reviewed,
    resourceType: 'sa_payroll_dmcs',
    resourceId: ids[0],
    metadata: { decision, requested: ids.length, applied, mode: selection.mode, skippedOwn: ownSkipped.length },
  })

  // No revalidatePath: SaPayrollClient router.refresh()es on ok (one render per click).
  return { ok: true, applied, skipped: [...skipped, ...failures] }
}

/** Live re-count for the shell's "Select all N matching" commit dialog: the
 *  ELIGIBLE rows — pending ∩ filter, minus the rows the reviewer unticked, minus
 *  their own DMCs — via the same gate and resolver the decision uses, so the
 *  typed-count gate and the dialog copy match what a decision would touch.
 *  Concurrent changes can still lower the applied count (the result toast reports
 *  applied/skipped). Throws on any failure (gate, own-lookup, either read): the
 *  shell shows its recount error and blocks Confirm. */
export async function recountSaPayrollSelection(selection: BulkSelection): Promise<number> {
  const g = await decisionGate()
  if (!g.ok) throw new Error(g.error)
  const resolved = await resolveDecidableIds(g, selection)
  if (!resolved.ok) throw new Error(resolved.error)
  return resolved.ids.length
}

// ── Nudge the SA ───────────────────────────────────────────────────────────

// NUDGE CLIENT: the admin's SESSION client (`g.supabase`) keeps every authorization
// read (the DMC row, the employee, periods, sound-offs). Only the notification
// dedupe read-back, the per-SA opt-out read and the card insert use the SERVICE-ROLE
// client, because `notifications` (own_notifications_read) and
// `user_notification_preferences` (own_prefs_all) are own-row-only under RLS: a session
// client would see only the ADMIN's rows, so "already nudged today" would never fire and
// an SA's opt-out would be invisible. reviewGate() stays the real authorization — the
// service role only replaces RLS-blind notification reads/writes. Without it we refuse
// rather than send blind (same rule as notifySaAboutDq in dq-fix-actions.ts).
const NUDGE_UNAVAILABLE_ERROR = NUDGE_TEXT.unavailable

/**
 * Remind ONE SA that a specific period is still unsubmitted. Used by the queue's
 * per-row Nudge button; the weekly cron uses the same sender with every period
 * the SA owes. Deliberately reports the skip reason back to the caller instead
 * of pretending to have sent — "already nudged today" and "no account" are both
 * things the reviewer needs to know (the second one is the real blocker: an SA
 * with no login can only be reached by phone).
 */
export async function nudgeSaAboutDmc(
  dmcId: string,
): Promise<{ ok: true; message: string } | { ok: false; error: string }> {
  const g = await reviewGate()
  if (!g.ok) return g
  if (!hasAdminClient()) return { ok: false, error: NUDGE_UNAVAILABLE_ERROR }

  const rl = await rateGate('sa_payroll_nudge', g.userId, { userId: g.userId, resourceType: 'sa_payroll_dmcs', resourceId: dmcId })
  if (!rl.allowed) return { ok: false, error: rateLimitError(rl, 'sa_payroll_nudge').message }

  const supabase = g.supabase as any

  const { data: row, error, status } = await supabase
    .from(VIEW)
    .select('sa_id, sa_name, payroll_period_id, period_code, period_start, period_end, period_deadline, submitted_at, queue_status')
    .eq('id', dmcId)
    .maybeSingle()
  // A failed read (error OR a lost response) is unknown, never "DMC not found"; the DB error text never reaches the toast.
  if (readFailed({ error, status })) return { ok: false, error: NUDGE_TEXT.failed }
  if (!row) return { ok: false, error: 'DMC not found.' }
  if (row.submitted_at) return { ok: false, error: 'That DMC has already been submitted.' }
  if (!row.payroll_period_id) return { ok: false, error: 'That DMC has no payroll period attached.' }

  const { data: emp } = await supabase
    .from('employees')
    .select('full_name, user_id, linked_user_ids')
    .eq('id', row.sa_id)
    .maybeSingle()
  // email is closed to `authenticated` by the employees column grant — read
  // separately with the service-role client, behind the same reviewGate().
  const empEmail = await loadOneEmployeePii(row.sa_id, ['email'], 'reviewGate() in this file (requireAdminSectionEdit)')
  // Multi-login SAs: match on user_id OR any linked account, or the nudge lands
  // in an inbox they no longer sign into.
  const userIds = [...new Set([emp?.user_id, ...((emp?.linked_user_ids as string[] | null) ?? [])].filter(Boolean))] as string[]

  const today = todayPHT()
  const periods: NudgePeriod[] = [{
    periodId: row.payroll_period_id,
    periodCode: row.period_code ?? '—',
    startDate: row.period_start,
    endDate: row.period_end,
    deadline: row.period_deadline ?? null,
    overdue: !!row.period_deadline && row.period_deadline < today,
  }]

  // Notification tables are RLS-blind to the admin's session — see NUDGE CLIENT above.
  const adminSb = createAdminClient()
  let res: Awaited<ReturnType<typeof sendUnsubmittedNudge>>
  try {
    const alreadyNudged = await loadTodaysNudgeKeys(adminSb, today)
    res = await sendUnsubmittedNudge(adminSb, {
      saId: row.sa_id,
      saName: emp?.full_name ?? row.sa_name ?? 'there',
      saEmail: empEmail?.email ?? null,
      userIds,
      periods,
      alreadyNudged,
    })
  } catch (e) {
    // A lost dedupe / opt-out read or a failed insert: answer with fixed text instead of rejecting (a rejection blanks the queue).
    console.error('[sa-payroll] nudge failed', e)
    return { ok: false, error: NUDGE_TEXT.failed }
  }

  if (res.skipped === 'already_nudged_today') {
    return { ok: false, error: `${row.sa_name ?? 'This SA'} was already nudged today — one reminder per day.` }
  }
  if (res.skipped === 'no_account') {
    return { ok: false, error: `${row.sa_name ?? 'This SA'} has no app account to notify — they have to be reached directly.` }
  }
  if (res.skipped === 'opted_out') {
    return { ok: false, error: `${row.sa_name ?? 'This SA'} has turned this reminder off in their notification settings.` }
  }
  if (res.skipped === 'registry_disabled') {
    return { ok: false, error: 'Payroll reminders are switched off in Notification Settings.' }
  }

  await logAuditEvent({
    action: AUDIT_ACTIONS.sa_payroll.nudged,
    resourceType: 'sa_payroll_dmcs',
    resourceId: dmcId,
    metadata: { saId: row.sa_id, periodCode: row.period_code, emailed: res.emailed },
  })

  return {
    ok: true,
    message: res.emailed > 0
      ? `Reminder sent to ${row.sa_name ?? 'the SA'} (in-app + email).`
      : `Reminder sent to ${row.sa_name ?? 'the SA'} in-app.`,
  }
}

/**
 * Remind one SA about EVERY elapsed period they still owe — the compliance
 * matrix's button.
 *
 * Deliberately not built on DMC ids: the matrix's worst cells are `missing`
 * (no row exists because the SA never opened the period at all), which
 * nudgeSaAboutDmc cannot address. This recomputes the obligation set from the
 * roster × periods the same way the weekly digest does, so the two send
 * identical lists.
 */
export async function nudgeSaAllOwed(
  saId: string,
): Promise<{ ok: true; message: string } | { ok: false; error: string }> {
  const g = await reviewGate()
  if (!g.ok) return g
  if (!hasAdminClient()) return { ok: false, error: NUDGE_UNAVAILABLE_ERROR }

  const rl = await rateGate('sa_payroll_nudge', g.userId, { userId: g.userId, resourceType: 'employees', resourceId: saId })
  if (!rl.allowed) return { ok: false, error: rateLimitError(rl, 'sa_payroll_nudge').message }

  const supabase = g.supabase as any
  const today = todayPHT()

  const [periodsRead, empRes, firstRead, empEmail] = await Promise.all([
    readSaPeriods(g.supabase),
    supabase.from('employees')
      .select('full_name, user_id, linked_user_ids').eq('id', saId).maybeSingle(),
    // Left-censoring anchor — never nudge about a period that ended before the
    // SA's first sound-off (nothing existed to submit).
    readFirstSoundoffDates(g.supabase, [saId]),
    // email is closed to `authenticated` by the employees column grant —
    // read separately with the service-role client, behind the same
    // reviewGate().
    loadOneEmployeePii(saId, ['email'], 'reviewGate() in this file (requireAdminSectionEdit)'),
  ])
  // A failed input read is unknown, never 'nothing to chase' and never 'no pre-data exemption' (that one SENDS reminders
  // for periods that predate the SA's data): refuse and send nothing. The employee read feeds the recipient (user ids) and
  // the name in the reminder, so a failed one refuses too rather than sending to nobody / to "there".
  if (!periodsRead.ok || !firstRead.ok || readFailed(empRes)) return { ok: false, error: NUDGE_TEXT.inputsUnavailable }
  const firstActivityBySa = firstRead.dates
  const elapsed = selectLookbackPeriods(periodsRead.periods, today)
  if (elapsed.length === 0) return { ok: false, error: NUDGE_TEXT.noElapsedPeriod }

  const periodIds = elapsed.map((p) => p.id)
  const periodStarts = elapsed.map((p) => p.start_date)
  const [deadlineRes, dmcRes] = await Promise.all([
    supabase.from('payroll_periods').select('id, dmc_submission_date').in('id', periodIds),
    // Matched by WINDOW — see the DmcEvidence note in lib/sa-payroll/obligations.ts.
    supabase.from(VIEW)
      .select('id, sa_id, period_start, period_end, review_status, submitted_at')
      .eq('sa_id', saId).in('period_start', periodStarts),
  ])

  // An unread DMC list would remind the SA for periods already submitted, so any failed read refuses like the loaders above.
  if (readFailed(deadlineRes) || readFailed(dmcRes)) return { ok: false, error: NUDGE_TEXT.inputsUnavailable }

  const cells = computeObligations({
    saIds: [saId],
    periods: elapsed,
    dmcs: (dmcRes.data ?? []) as DmcEvidence[],
    deadlines: Object.fromEntries(
      ((deadlineRes.data ?? []) as { id: string; dmc_submission_date: string | null }[])
        .map((r) => [r.id, r.dmc_submission_date ?? null]),
    ),
    firstActivityBySa,
    today,
  })
  const owed = owedBySa(cells, saId)
  if (owed.length === 0) return { ok: false, error: NUDGE_TEXT.nothingOutstanding }

  // Annotate each owed period with its open-duty count so the reminder says
  // "fix the sound-offs first" where Submit is actually blocked. Counted by the
  // shared strict scan (uncapped; a failed read is null, never zero). Advisory —
  // an unavailable scan (null, or a throw) degrades to the plain copy.
  let openDutyByPair = new Map<string, number>()
  try {
    const counts = await openDutyCountsForPairs(
      g.supabase,
      owed.map((c) => ({ saId, periodStart: c.period.start_date, periodEnd: c.period.end_date })),
      Date.now(),
    )
    if (counts) openDutyByPair = counts
  } catch { /* plain copy */ }

  const emp = empRes.data
  const userIds = [...new Set([emp?.user_id, ...((emp?.linked_user_ids as string[] | null) ?? [])].filter(Boolean))] as string[]
  // Notification tables are RLS-blind to the admin's session — see NUDGE CLIENT above.
  const adminSb = createAdminClient()
  let res: Awaited<ReturnType<typeof sendUnsubmittedNudge>>
  try {
    const alreadyNudged = await loadTodaysNudgeKeys(adminSb, today)
    res = await sendUnsubmittedNudge(adminSb, {
      saId,
      saName: emp?.full_name ?? 'there',
      saEmail: empEmail?.email ?? null,
      userIds,
      periods: owed.map((c) => toNudgePeriod(
        c,
        openDutyByPair.get(saLedgerPairKey({ saId, periodStart: c.period.start_date, periodEnd: c.period.end_date })),
      )),
      alreadyNudged,
    })
  } catch (e) {
    console.error('[sa-payroll] nudge failed', e)
    return { ok: false, error: NUDGE_TEXT.failed }
  }

  if (res.skipped === 'already_nudged_today') {
    return { ok: false, error: NUDGE_TEXT.alreadyToday }
  }
  if (res.skipped === 'no_account') {
    return { ok: false, error: NUDGE_TEXT.noAccount }
  }
  if (res.skipped === 'opted_out') {
    return { ok: false, error: NUDGE_TEXT.optedOut }
  }
  if (res.skipped === 'registry_disabled') {
    return { ok: false, error: NUDGE_TEXT.registryDisabled }
  }

  await logAuditEvent({
    action: AUDIT_ACTIONS.sa_payroll.nudged,
    resourceType: 'employees',
    resourceId: saId,
    metadata: { periods: owed.length, emailed: res.emailed, source: 'compliance' },
  })

  const n = owed.length
  return {
    ok: true,
    message: `Reminder sent for ${n} outstanding ${n === 1 ? 'period' : 'periods'}${res.emailed > 0 ? ' (in-app + email)' : ' in-app'}.`,
  }
}
