'use server'

// Findings worklist server actions (PR5). Read = view-gated (admin +
// section-view classification). Status change / backfill = edit-gated
// (requireSectionEdit). Status writes use the service-role admin client with a
// pre-update state guard (optimistic lock), mirroring discipline-cases'
// recordActionTaken.

import { requireAdmin } from '@/lib/auth'
import { getAdminAccess, canViewSection } from '@/lib/admin-rbac/access'
import { requireSectionEdit } from '@/lib/admin-rbac/require'
import { createAdminClient, hasAdminClient } from '@/lib/supabase/admin'
import { AUDIT_ACTIONS, logAuditEvent } from '@/lib/audit-log'
import { loadFindings, type FindingFilters, type FindingsPage, type FindingStatus } from '@/lib/post-inspections/load-findings'
import { backfillDetachmentFindings } from '@/lib/post-inspections/process-findings'
import { NEXT_STATUS, buildStatusPatch, planBulkTransition } from '@/lib/post-inspections/findings-status'
import { selectInChunks } from '@/lib/supabase/chunked-in'
import { formatBlotterCase } from '@/lib/ias/blotter'
import { buildFindingIasDraft, SUBJECT_ROLE_BY_KIND, type SubjectRole } from '@/lib/post-inspections/escalate-to-ias'
import { getIasLinksForFindings } from '@/lib/post-inspections/ias-links'
import { isPermanentOutStatus } from '@/lib/employee-statuses'
import { darAttributionKeys, SUBMITTED_DAR_STATES } from '@/lib/post-inspections/dar-attribution'
import { todayPHT } from '@/lib/datetime/pht'

type Result<T> = { ok: true; data: T } | { error: string }

function fail(e: unknown, fallback: string): { error: string } {
  const err = e as { digest?: string; message?: string }
  if (err?.digest?.startsWith('NEXT_REDIRECT')) throw e
  return { error: err?.message ?? fallback }
}

async function viewGate(): Promise<string | null> {
  await requireAdmin()
  const access = await getAdminAccess()
  if (!canViewSection(access, 'post-inspections')) return 'Not authorized.'
  return null
}

export async function fetchFindings(filters: FindingFilters): Promise<Result<FindingsPage>> {
  try {
    const denied = await viewGate()
    if (denied) return { error: denied }
    return { ok: true, data: await loadFindings(filters) }
  } catch (e) { return fail(e, 'Could not load findings.') }
}

export async function setFindingStatus(input: {
  findingId: string
  status: FindingStatus
  note?: string
}): Promise<{ ok: true } | { error: string }> {
  try {
    await requireAdmin()
    const edit = await requireSectionEdit('post-inspections')
    if (!edit.ok) return { error: edit.error }
    if (!hasAdminClient()) return { error: 'Server not configured for this action.' }
    /* eslint-disable @typescript-eslint/no-explicit-any */
    const sb = createAdminClient() as any

    const { data: rec } = await sb.from('inspection_findings')
      .select('id, status').eq('id', input.findingId).maybeSingle()
    if (!rec) return { error: 'Finding not found.' }
    if (rec.status === input.status) return { ok: true } // idempotent no-op
    if (!NEXT_STATUS[rec.status as FindingStatus].includes(input.status)) {
      return { error: `Cannot move a ${rec.status} finding to ${input.status}.` }
    }

    const nowIso = new Date().toISOString()
    const patch = buildStatusPatch(input.status, edit.access.userId, nowIso, input.note)

    const { error } = await sb.from('inspection_findings')
      .update(patch).eq('id', input.findingId).eq('status', rec.status) // optimistic lock on prior status
    /* eslint-enable @typescript-eslint/no-explicit-any */
    if (error) return { error: 'Could not update the finding.' }

    void logAuditEvent({
      action: AUDIT_ACTIONS.post_inspections.finding_status,
      resourceType: 'inspection_findings', resourceId: input.findingId,
      metadata: { from: rec.status, to: input.status, note: input.note ?? null },
    }).catch(() => {})
    // no revalidatePath — FindingsClient.act / SubmissionDrawer.resolveFinding safe-refresh (one render per click).
    return { ok: true }
  } catch (e) { return fail(e, 'Could not update the finding.') }
}

export async function runFindingsBackfill(input: {
  detachmentId: string; from: string; to: string
}): Promise<Result<{ processed: number }>> {
  try {
    await requireAdmin()
    const edit = await requireSectionEdit('post-inspections')
    if (!edit.ok) return { error: edit.error }
    const res = await backfillDetachmentFindings(input.detachmentId, input.from, input.to)
    void logAuditEvent({
      action: AUDIT_ACTIONS.post_inspections.finding_backfill,
      resourceType: 'detachment', resourceId: input.detachmentId,
      metadata: { from: input.from, to: input.to, processed: res.processed },
    }).catch(() => {})
    // no revalidatePath — FindingsClient.backfill safe-refreshes (one render per click).
    return { ok: true, data: res }
  } catch (e) { return fail(e, 'Could not run the findings backfill.') }
}

const ALL_STATUSES: FindingStatus[] = ['open', 'reviewed', 'resolved']

export type FindingsBulkResult =
  | { ok: true; applied: number; skipped: { id: string; reason: string }[]; undoItems: { id: string; prev: FindingStatus }[] }
  | { error: string }

/** Bulk mark-reviewed / resolve / reopen for the worklist selection.
 *  Page-scoped selection (≤ perPage rows); per-row optimistic lock; rows
 *  that are ineligible or changed since selection are skipped with a
 *  reason. Returns the applied rows' prior statuses so the toast can undo. */
export async function bulkSetFindingStatus(input: {
  ids: string[]
  status: FindingStatus
}): Promise<FindingsBulkResult> {
  try {
    await requireAdmin()
    const edit = await requireSectionEdit('post-inspections')
    if (!edit.ok) return { error: edit.error }
    if (!hasAdminClient()) return { error: 'Server not configured for this action.' }
    if (!ALL_STATUSES.includes(input.status)) return { error: 'Invalid status.' }
    const ids = [...new Set(input.ids)].slice(0, 200) // selection is page-scoped; hard cap
    if (ids.length === 0) return { ok: true, applied: 0, skipped: [], undoItems: [] }
    /* eslint-disable @typescript-eslint/no-explicit-any */
    const sb = createAdminClient() as any
    const rows = await selectInChunks<{ id: string; status: FindingStatus }>(ids, async (chunk) => {
      const res = await sb.from('inspection_findings').select('id, status').in('id', chunk)
      if (res.error) throw new Error(res.error.message)
      return { data: res.data ?? [] }
    })
    const byId = new Set(rows.map((r) => r.id))
    const plan = planBulkTransition(rows, input.status)
    const skipped = [
      ...ids.filter((id) => !byId.has(id)).map((id) => ({ id, reason: 'not found' })),
      ...plan.skipped,
    ]
    const nowIso = new Date().toISOString()
    const undoItems: { id: string; prev: FindingStatus }[] = []
    for (const item of plan.eligible) {
      const patch = buildStatusPatch(input.status, edit.access.userId, nowIso)
      // .select('id') detects an optimistic-lock miss (0 rows) — a bare
      // update reports success even when the lock filtered everything out.
      const { data, error } = await sb.from('inspection_findings')
        .update(patch).eq('id', item.id).eq('status', item.prev).select('id')
      if (error || !data?.length) { skipped.push({ id: item.id, reason: 'changed since selection' }); continue }
      undoItems.push(item)
      void logAuditEvent({
        action: AUDIT_ACTIONS.post_inspections.finding_status,
        resourceType: 'inspection_findings', resourceId: item.id,
        metadata: { from: item.prev, to: input.status, bulk: true },
      }).catch(() => {})
    }
    /* eslint-enable @typescript-eslint/no-explicit-any */
    // no revalidatePath — FindingsBulkBar (onDone) safe-refreshes (one render per click).
    return { ok: true, applied: undoItems.length, skipped, undoItems }
  } catch (e) { return fail(e, 'Could not update the findings.') }
}

/** Restore findings to their recorded prior status (the Undo in the toast,
 *  single AND bulk). Deliberately transition-map-exempt — e.g. undoing a
 *  Resolve on a previously-reviewed finding needs resolved → reviewed, which
 *  NEXT_STATUS lacks. Locked on `from` (the status the original action set),
 *  so a row someone else touched in the meantime is skipped, not clobbered.
 *  Same edit gate as the forward actions — no extra privilege. */
export async function undoFindingStatus(input: {
  items: { id: string; prev: FindingStatus }[]
  from: FindingStatus
}): Promise<FindingsBulkResult> {
  try {
    await requireAdmin()
    const edit = await requireSectionEdit('post-inspections')
    if (!edit.ok) return { error: edit.error }
    if (!hasAdminClient()) return { error: 'Server not configured for this action.' }
    if (!ALL_STATUSES.includes(input.from)) return { error: 'Invalid status.' }
    const items = input.items
      .filter((i) => ALL_STATUSES.includes(i.prev) && i.prev !== input.from)
      .slice(0, 200)
    if (items.length === 0) return { ok: true, applied: 0, skipped: [], undoItems: [] }
    /* eslint-disable @typescript-eslint/no-explicit-any */
    const sb = createAdminClient() as any
    const nowIso = new Date().toISOString()
    let applied = 0
    const skipped: { id: string; reason: string }[] = []
    for (const item of items) {
      const patch = buildStatusPatch(item.prev, edit.access.userId, nowIso)
      const { data, error } = await sb.from('inspection_findings')
        .update(patch).eq('id', item.id).eq('status', input.from).select('id')
      if (error || !data?.length) { skipped.push({ id: item.id, reason: 'changed since' }); continue }
      applied++
      void logAuditEvent({
        action: AUDIT_ACTIONS.post_inspections.finding_status,
        resourceType: 'inspection_findings', resourceId: item.id,
        metadata: { from: input.from, to: item.prev, undo: true },
      }).catch(() => {})
    }
    /* eslint-enable @typescript-eslint/no-explicit-any */
    // no revalidatePath — FindingsBulkBar / FindingsClient undo safe-refresh (one render per click).
    return { ok: true, applied, skipped, undoItems: [] }
  } catch (e) { return fail(e, 'Could not undo.') }
}

/** Resolve the suggested subject for a finding. Returns null when nothing is
 *  attributable (e.g. a missed_round on a day with no submitted DAR) — that is
 *  the "Unattributed" bucket the compliance matrix already models, NOT an
 *  error. The dialog then opens with an empty picker. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function suggestSubject(sb: any, finding: any, submission: any): Promise<
  { employeeId: string; fullName: string; role: SubjectRole } | null
> {
  const role = SUBJECT_ROLE_BY_KIND[finding.kind as keyof typeof SUBJECT_ROLE_BY_KIND]
  if (role === 'guard') {
    if (!submission?.guard_id) return null
    return { employeeId: submission.guard_id, fullName: submission.guard_name_snapshot ?? '[Unknown guard]', role }
  }
  // role === 'filer'
  if (submission?.submitted_by_employee_id) {
    const { data: emp } = await sb.from('employees')
      .select('id, full_name').eq('id', submission.submitted_by_employee_id).maybeSingle()
    if (emp) return { employeeId: emp.id, fullName: emp.full_name ?? '[Unknown]', role }
    return null
  }
  // Only missed_round is attributed through the DAR — it is the one kind with
  // no submission at all. Guarding on kind rather than on the absence of
  // details keys: submitted_by_employee_id is nullable, so a distance/pattern
  // finding can reach here, and must resolve to "unattributed" rather than
  // borrowing the supervisory post's DAR guard.
  if (finding.kind !== 'missed_round') return null
  // missed_round: no submission at all — attribute through the DAR entry on the
  // supervisory post. The draft_or_submitted filter is load-bearing: it is the
  // PR4 fix (20260707130000) that stops a never-confirmed draft DAR from
  // blaming the drafted guard, and this must agree with the compliance matrix.
  const keys = darAttributionKeys(finding.details)
  if (!keys) return null
  const { data: dar } = await sb.from('dar_entries')
    .select('guard_id, employees!guard_id(full_name)')
    .eq('post_id', keys.postId)
    .eq('work_date', keys.workDate)
    .eq('shift', keys.shift)
    .in('draft_or_submitted', SUBMITTED_DAR_STATES as unknown as string[])
    .maybeSingle()
  if (!dar?.guard_id) return null
  return { employeeId: dar.guard_id, fullName: dar.employees?.full_name ?? '[Unknown]', role }
}

export async function getFindingEscalationPrefill(findingId: string): Promise<Result<{
  findingTitle: string
  kind: string
  severity: string
  subject: { employeeId: string; fullName: string; role: SubjectRole } | null
  narrative: string
  alreadyIasId: string | null
}>> {
  try {
    const denied = await viewGate()
    if (denied) return { error: denied }
    if (!hasAdminClient()) return { error: 'Server not configured for this action.' }
    /* eslint-disable @typescript-eslint/no-explicit-any */
    const sb = createAdminClient() as any
    const { data: f } = await sb.from('inspection_findings')
      .select('id, detachment_id, submission_id, kind, severity, title, details, detachments!inner(name)')
      .eq('id', findingId).maybeSingle()
    if (!f) return { error: 'Finding not found.' }

    const links = await getIasLinksForFindings(sb, [findingId])
    const existing = links.get(findingId)

    const { data: sub } = f.submission_id
      ? await sb.from('inspection_submissions')
          .select('post_name_snapshot, inspection_date, shift, round_no, filed_at, guard_id, guard_name_snapshot, submitted_by_employee_id')
          .eq('id', f.submission_id).maybeSingle()
      : { data: null }

    const subject = await suggestSubject(sb, f, sub)
    const narrative = subject
      ? buildFindingIasDraft({
          finding: { id: f.id, kind: f.kind, severity: f.severity, title: f.title, details: f.details ?? {}, detachmentId: f.detachment_id },
          subject,
          detachmentName: f.detachments?.name ?? '[Unknown detachment]',
          submission: sub ? {
            postNameSnapshot: sub.post_name_snapshot, inspectionDate: sub.inspection_date,
            shift: sub.shift, roundNo: sub.round_no, filedAt: sub.filed_at,
          } : null,
        }).incident_what ?? ''
      : ''
    /* eslint-enable @typescript-eslint/no-explicit-any */
    return { ok: true, data: {
      findingTitle: f.title, kind: f.kind, severity: f.severity,
      subject, narrative, alreadyIasId: existing?.id ?? null,
    } }
  } catch (e) { return fail(e, 'Could not prepare the escalation.') }
}

export async function escalateFindingToIas(input: {
  findingId: string
  subjectEmployeeId: string
}): Promise<Result<{ iasId: string; blotterCaseNo: string; alreadyExisted: boolean }>> {
  try {
    await requireAdmin()
    const edit = await requireSectionEdit('post-inspections')
    if (!edit.ok) return { error: edit.error }
    if (!hasAdminClient()) return { error: 'Server not configured for this action.' }
    /* eslint-disable @typescript-eslint/no-explicit-any */
    const sb = createAdminClient() as any

    const { data: f } = await sb.from('inspection_findings')
      .select('id, detachment_id, submission_id, kind, severity, title, details, status, detachments!inner(name)')
      .eq('id', input.findingId).maybeSingle()
    if (!f) return { error: 'Finding not found.' }

    // Idempotency: adopt an existing case rather than minting a second one.
    // Queried directly (not via getIasLinksForFindings) because that helper
    // swallows read errors by design — fine for a display badge, but here a
    // silent empty result would burn a permanent blotter number on a finding
    // that already has a case.
    const { data: pre, error: preErr } = await sb.from('ias_records')
      .select('id, blotter_case_no')
      .eq('source_type', 'post_inspection_finding')
      .eq('source_id', input.findingId).maybeSingle()
    if (preErr) return { error: 'Could not verify whether this finding already has a case. Try again.' }
    if (pre) {
      return { ok: true, data: { iasId: pre.id, blotterCaseNo: pre.blotter_case_no ?? '—', alreadyExisted: true } }
    }

    // A server action is its own POST endpoint — re-validate the subject
    // server-side. The picker's filter is not a control.
    const { data: emp } = await sb.from('employees')
      .select('id, full_name, status').eq('id', input.subjectEmployeeId).maybeSingle()
    if (!emp) return { error: 'Pick a valid employee to file the case against.' }
    if (isPermanentOutStatus(emp.status)) {
      return { error: `Cannot file a case against a ${emp.status} employee.` }
    }

    const { data: sub } = f.submission_id
      ? await sb.from('inspection_submissions')
          .select('post_name_snapshot, inspection_date, shift, round_no, filed_at')
          .eq('id', f.submission_id).maybeSingle()
      : { data: null }

    const role = SUBJECT_ROLE_BY_KIND[f.kind as keyof typeof SUBJECT_ROLE_BY_KIND]
    const draft = buildFindingIasDraft({
      finding: { id: f.id, kind: f.kind, severity: f.severity, title: f.title, details: f.details ?? {}, detachmentId: f.detachment_id },
      subject: { employeeId: emp.id, fullName: emp.full_name ?? '[Unknown]', role },
      detachmentName: f.detachments?.name ?? '[Unknown detachment]',
      submission: sub ? {
        postNameSnapshot: sub.post_name_snapshot, inspectionDate: sub.inspection_date,
        shift: sub.shift, roundNo: sub.round_no, filedAt: sub.filed_at,
      } : null,
    })

    const { data: seq, error: seqErr } = await sb.rpc('next_ias_blotter_no')
    if (seqErr || seq == null) return { error: `Failed to allocate blotter: ${seqErr?.message ?? 'no value'}` }
    const blotterNo = formatBlotterCase(Number(todayPHT().slice(0, 4)), Number(seq))

    const { data: ias, error: iasErr } = await sb.from('ias_records').insert({
      blotter_case_no: blotterNo,
      guard_id: draft.guard_id,
      detachment_id: draft.detachment_id ?? null,
      filed_by: edit.access.userId,
      deviation: draft.deviation,
      time_observed: draft.time_observed,
      incident_who: draft.incident_who,
      incident_what: draft.incident_what,
      incident_where: draft.incident_where,
      incident_when: draft.incident_when,
      incident_why: draft.incident_why,
      source_type: 'post_inspection_finding',
      source_id: input.findingId,
    }).select('id').single()

    if (iasErr || !ias) {
      if (iasErr?.code === '23505') {
        // Raced with another filer — the partial unique index fired. Adopt the winner.
        const { data: again, error: againErr } = await sb.from('ias_records')
          .select('id, blotter_case_no')
          .eq('source_type', 'post_inspection_finding')
          .eq('source_id', input.findingId).maybeSingle()
        if (againErr) return { error: `A case already exists for this finding, but it could not be looked up: ${againErr.message}` }
        if (again) return { ok: true, data: { iasId: again.id, blotterCaseNo: again.blotter_case_no ?? '—', alreadyExisted: true } }
      } else {
        // Any other failure (network blip, statement timeout, a future
        // CHECK/FK violation) leaves blotterNo consumed with no row created.
        // Restructuring allocate-then-insert is out of scope — it's a
        // repo-wide convention across the other IAS call sites — so at least
        // make the gap explainable rather than requiring sequence archaeology.
        console.error('[post-inspections] escalate: blotter number consumed but no ias_records row created', {
          blotterNo,
          findingId: input.findingId,
          code: iasErr?.code,
          error: iasErr,
        })
      }
      return { error: `Failed to create the discipline case: ${iasErr?.message ?? 'unknown'}` }
    }

    // Advance open → reviewed through the shared patch builder so audit, undo
    // and bulk semantics stay identical. Best-effort: the case is already
    // filed, so a lost race here must NOT fail the escalation.
    if (f.status === 'open') {
      const nowIso = new Date().toISOString()
      await sb.from('inspection_findings')
        .update(buildStatusPatch('reviewed', edit.access.userId, nowIso))
        .eq('id', input.findingId).eq('status', 'open').select('id')
    }
    /* eslint-enable @typescript-eslint/no-explicit-any */

    void logAuditEvent({
      action: AUDIT_ACTIONS.post_inspections.finding_escalate_ias,
      resourceType: 'inspection_findings', resourceId: input.findingId,
      metadata: {
        ias_id: ias.id, blotter_case_no: blotterNo,
        subject_employee_id: emp.id, subject_role: role, kind: f.kind,
      },
    }).catch(() => {})

    // no revalidatePath — EscalateFindingModal safe-refreshes (one render per click).
    return { ok: true, data: { iasId: ias.id, blotterCaseNo: blotterNo, alreadyExisted: false } }
  } catch (e) { return fail(e, 'Could not file the discipline case.') }
}
