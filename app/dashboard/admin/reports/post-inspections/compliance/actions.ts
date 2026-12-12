'use server'

// Audit-page server actions for Post Inspections PR4.
//
// Reads (fetchCellSubmissions / fetchSubmissionDetail): view-gated — admin
// role + the post-inspections section-view classification. layout.tsx
// already gates the *page*, but these are called directly from the client
// drawer, so they need their own gate.
//
// Amend: edit-gated, mirroring ../actions.ts's gate() idiom (requireAdmin +
// requireSectionEdit) and the dormant amendDAR shape (reason + optimistic
// lock on updated_at + audit event).

import { revalidatePath } from 'next/cache'
import { requireAdmin } from '@/lib/auth'
import { getAdminAccess, canViewSection } from '@/lib/admin-rbac/access'
import { requireSectionEdit } from '@/lib/admin-rbac/require'
import { createClient } from '@/lib/supabase/server'
import { createAdminClient, hasAdminClient } from '@/lib/supabase/admin'
import { AUDIT_ACTIONS, logAuditEvent } from '@/lib/audit-log'
import {
  loadCellSubmissions, loadSubmissionDetail,
  type CellSubmissionRow, type SubmissionDetail,
} from '@/lib/post-inspections/load-compliance'
import { inferRound, inspectionDateForShift, phtMinuteOfDay } from '@/lib/post-inspections/rounds'
import type { InspectionRoundWindow, InspectionShift } from '@/lib/post-inspections/types'

type Result<T> = { ok: true; data: T } | { error: string }

const INDEX_PATH = '/dashboard/admin/reports/post-inspections'

function fail(e: unknown, fallback: string): { error: string } {
  const err = e as { digest?: string; message?: string }
  if (err?.digest?.startsWith('NEXT_REDIRECT')) throw e
  return { error: err?.message ?? fallback }
}

/* eslint-disable @typescript-eslint/no-explicit-any */
// Recompute the persisted inspection_date/round_no for a submission moving to
// newShift (both derive from filed_at × shift). Shared by single amend + bulk.
async function shiftRecomputeFields(
  supabase: any, detachmentId: string, filedAt: string, newShift: InspectionShift,
): Promise<{ inspection_date: string; round_no: number | null }> {
  const ms = Date.parse(filedAt)
  const newInspectionDate = inspectionDateForShift(newShift, ms)
  const { data: windowsData } = await supabase
    .from('inspection_round_windows')
    .select('id, detachment_id, shift, round_no, start_time, end_time')
    .eq('detachment_id', detachmentId)
  const windows = (windowsData ?? []) as InspectionRoundWindow[]
  const newRoundNo = inferRound(windows, newShift, phtMinuteOfDay(ms))
  return { inspection_date: newInspectionDate, round_no: newRoundNo }
}
/* eslint-enable @typescript-eslint/no-explicit-any */

/** View gate for read actions: admin role + section-view classification. */
async function viewGate(): Promise<string | null> {
  await requireAdmin()
  const access = await getAdminAccess()
  if (!canViewSection(access, 'post-inspections')) return 'Not authorized.'
  return null
}

export async function fetchCellSubmissions(input: {
  detachmentId: string
  assignmentId: string
  day: string
}): Promise<Result<CellSubmissionRow[]>> {
  try {
    const denied = await viewGate()
    if (denied) return { error: denied }
    const data = await loadCellSubmissions(input.detachmentId, input.assignmentId, input.day)
    return { ok: true, data }
  } catch (e) {
    return fail(e, 'Could not load the submissions for this cell.')
  }
}

export async function fetchSubmissionDetail(input: {
  submissionId: string
}): Promise<Result<SubmissionDetail>> {
  try {
    const denied = await viewGate()
    if (denied) return { error: denied }
    const detail = await loadSubmissionDetail(input.submissionId)
    if (!detail) return { error: 'Submission not found.' }
    return { ok: true, data: detail }
  } catch (e) {
    return fail(e, 'Could not load this submission.')
  }
}

export async function amendInspectionSubmission(input: {
  submissionId: string
  patch: {
    guardId?: string | null       // undefined = untouched; null = clear (manual name)
    guardNameManual?: string
    postId?: string
    shift?: InspectionShift
  }
  reason: string
  expectedUpdatedAt: string
}): Promise<{ ok: true } | { error: string }> {
  try {
    await requireAdmin()
    const edit = await requireSectionEdit('post-inspections')
    if (!edit.ok) return { error: edit.error }

    const reason = input.reason.trim()
    if (!reason) return { error: 'A reason is required to amend a submission.' }

    const supabase = await createClient()
    /* eslint-disable @typescript-eslint/no-explicit-any */
    const { data: row } = await (supabase as any)
      .from('inspection_submissions').select('*').eq('id', input.submissionId).maybeSingle()
    if (!row) return { error: 'Submission not found.' }
    if (row.updated_at !== input.expectedUpdatedAt) {
      return { error: 'Someone else changed this submission — reload and try again.' }
    }

    const patch: Record<string, unknown> = { status: 'amended' }
    const changed: Record<string, { from: unknown; to: unknown }> = {}

    // Loads (and caches) a detachment_posts row by id — shared between the
    // postId-amend branch and the shift-conflict check below, which need the
    // SAME effective post when both are amended together.
    type PostRow = { id: string; post_name: string; detachment_id: string; shift_filter: 'DS' | 'NS' | 'BOTH' | null }
    let loadedPost: PostRow | null = null
    async function loadPost(postId: string): Promise<PostRow | null> {
      if (loadedPost?.id === postId) return loadedPost
      const { data } = await (supabase as any)
        .from('detachment_posts')
        .select('id, post_name, detachment_id, shift_filter')
        .eq('id', postId).maybeSingle()
      loadedPost = (data as PostRow | null) ?? null
      return loadedPost
    }

    if (input.patch.postId !== undefined) {
      const post = await loadPost(input.patch.postId)
      if (!post || post.detachment_id !== row.detachment_id) {
        return { error: 'That post does not belong to this detachment.' }
      }
      const { data: qp } = await (supabase as any)
        .from('inspection_quadrant_posts').select('quadrant_id')
        .eq('post_id', post.id).maybeSingle()
      patch.post_id = post.id
      patch.post_name_snapshot = post.post_name
      patch.quadrant_id = qp?.quadrant_id ?? null
      changed.post_id = { from: row.post_id, to: post.id }
    }

    if (input.patch.shift !== undefined) {
      if (input.patch.shift !== 'DS' && input.patch.shift !== 'NS') return { error: 'Invalid shift.' }
      const newShift = input.patch.shift
      // The EFFECTIVE post: the patched post if postId is also being
      // amended this call, else the submission's current post. A shift that
      // conflicts with that post's shift_filter would make the submission
      // vanish from every matrix cell (the RPC's `covered` CTE filters on
      // shift_filter matching the assignment shift).
      const effectivePostId = (patch.post_id as string | undefined) ?? row.post_id
      const effectivePost = await loadPost(effectivePostId)
      if (
        effectivePost?.shift_filter
        && effectivePost.shift_filter !== 'BOTH'
        && effectivePost.shift_filter !== newShift
      ) {
        return { error: `That post only takes ${effectivePost.shift_filter} duty — pick the matching shift or amend the post too.` }
      }
      patch.shift = newShift
      changed.shift = { from: row.shift, to: newShift }

      if (newShift !== row.shift) {
        // inspection_date/round_no are both derived from filed_at × shift;
        // leaving them stale would desync the supervisor portal (queries by
        // the STORED values) from the matrix (recomputes from filed_at at
        // read time) — recompute and persist both.
        const recompute = await shiftRecomputeFields(supabase, row.detachment_id, row.filed_at, newShift)
        patch.inspection_date = recompute.inspection_date
        patch.round_no = recompute.round_no
        changed.inspection_date = { from: row.inspection_date, to: recompute.inspection_date }
        changed.round_no = { from: row.round_no, to: recompute.round_no }
      }
    }

    if (input.patch.guardId !== undefined) {
      if (input.patch.guardId) {
        // Name re-resolved server-side — never trusted from the client with an id.
        const { data: emp } = await (supabase as any)
          .from('employees').select('id, full_name').eq('id', input.patch.guardId).maybeSingle()
        if (!emp) return { error: 'Guard not found.' }
        patch.guard_id = emp.id
        patch.guard_name_snapshot = emp.full_name
      } else {
        const manual = (input.patch.guardNameManual ?? '').trim()
        patch.guard_id = null
        patch.guard_name_snapshot = manual || null
      }
      changed.guard = {
        from: { id: row.guard_id, name: row.guard_name_snapshot },
        to: { id: patch.guard_id, name: patch.guard_name_snapshot },
      }
    }

    if (Object.keys(changed).length === 0) return { error: 'Nothing to amend.' }

    const { data: updated, error } = await (supabase as any)
      .from('inspection_submissions')
      .update(patch)
      .eq('id', input.submissionId)
      .eq('updated_at', input.expectedUpdatedAt) // optimistic lock, amendDAR-style
      .select('id')
    /* eslint-enable @typescript-eslint/no-explicit-any */
    if (error) return { error: 'Could not amend the submission.' }
    if (!updated || updated.length === 0) {
      return { error: 'Someone else changed this submission — reload and try again.' }
    }

    void logAuditEvent({
      action: AUDIT_ACTIONS.post_inspections.amend,
      resourceType: 'inspection_submissions',
      resourceId: input.submissionId,
      metadata: { reason, changed },
    }).catch(() => {})
    revalidatePath(INDEX_PATH)
    return { ok: true }
  } catch (e) {
    return fail(e, 'Could not amend the submission.')
  }
}

export type BulkResult = { ok: true; applied: number; skipped: { id: string; reason: string }[] } | { error: string }

const MAX_BULK = 200

/** Void submissions filed in error: excluded from compliance, findings auto-
 *  resolved. Reversible via restore. Reason required. */
export async function voidInspectionSubmissions(input: { ids: string[]; reason: string }): Promise<BulkResult> {
  try {
    await requireAdmin()
    const edit = await requireSectionEdit('post-inspections')
    if (!edit.ok) return { error: edit.error }
    const reason = input.reason.trim()
    if (!reason) return { error: 'A reason is required to void submissions.' }
    const ids = [...new Set(input.ids)].slice(0, MAX_BULK)
    if (ids.length === 0) return { ok: true, applied: 0, skipped: [] }

    const supabase = await createClient()
    const adminSb = hasAdminClient() ? (createAdminClient() as any) : null
    /* eslint-disable @typescript-eslint/no-explicit-any */
    let applied = 0
    const skipped: { id: string; reason: string }[] = []
    for (const id of ids) {
      const { data: row } = await (supabase as any).from('inspection_submissions')
        .select('id, voided_at').eq('id', id).maybeSingle()
      if (!row) { skipped.push({ id, reason: 'not found' }); continue }
      if (row.voided_at) { skipped.push({ id, reason: 'already voided' }); continue }
      const { error } = await (supabase as any).from('inspection_submissions')
        .update({ voided_at: new Date().toISOString(), voided_by: edit.access.userId, void_reason: reason })
        .eq('id', id).is('voided_at', null)
      if (error) { skipped.push({ id, reason: 'update failed' }); continue }
      applied++
      // Best-effort: auto-resolve this submission's open findings.
      if (adminSb) {
        try {
          await adminSb.from('inspection_findings')
            .update({ status: 'resolved', resolved_by: edit.access.userId, resolved_at: new Date().toISOString(), resolution_note: 'Submission voided.' })
            .eq('submission_id', id).neq('status', 'resolved')
        } catch { /* findings write is best-effort — never fail the void */ }
      }
      void logAuditEvent({
        action: AUDIT_ACTIONS.post_inspections.void, resourceType: 'inspection_submissions',
        resourceId: id, metadata: { reason },
      }).catch(() => {})
    }
    /* eslint-enable @typescript-eslint/no-explicit-any */
    revalidatePath(INDEX_PATH)
    return { ok: true, applied, skipped }
  } catch (e) { return fail(e, 'Could not void the submissions.') }
}

/** Restore voided submissions (reason required for the audit trail). */
export async function restoreInspectionSubmissions(input: { ids: string[]; reason: string }): Promise<BulkResult> {
  try {
    await requireAdmin()
    const edit = await requireSectionEdit('post-inspections')
    if (!edit.ok) return { error: edit.error }
    const reason = input.reason.trim()
    if (!reason) return { error: 'A reason is required to restore submissions.' }
    const ids = [...new Set(input.ids)].slice(0, MAX_BULK)
    const supabase = await createClient()
    /* eslint-disable @typescript-eslint/no-explicit-any */
    let applied = 0
    const skipped: { id: string; reason: string }[] = []
    for (const id of ids) {
      const { data: row } = await (supabase as any).from('inspection_submissions').select('id, voided_at').eq('id', id).maybeSingle()
      if (!row) { skipped.push({ id, reason: 'not found' }); continue }
      if (!row.voided_at) { skipped.push({ id, reason: 'not voided' }); continue }
      const { error } = await (supabase as any).from('inspection_submissions')
        .update({ voided_at: null, voided_by: null, void_reason: null }).eq('id', id)
      if (error) { skipped.push({ id, reason: 'update failed' }); continue }
      applied++
      void logAuditEvent({ action: AUDIT_ACTIONS.post_inspections.unvoid, resourceType: 'inspection_submissions', resourceId: id, metadata: { reason } }).catch(() => {})
    }
    /* eslint-enable @typescript-eslint/no-explicit-any */
    // Re-derive findings for restored submissions (best-effort, non-blocking).
    void import('@/lib/post-inspections/process-findings').then(async (m) => {
      for (const id of ids) await m.processSubmissionFindings(id).catch(() => {})
    }).catch(() => {})
    revalidatePath(INDEX_PATH)
    return { ok: true, applied, skipped }
  } catch (e) { return fail(e, 'Could not restore the submissions.') }
}

/** Bulk-amend the shift of several submissions (the one uniform, matrix-
 *  affecting field). Skips rows whose post shift_filter conflicts. */
export async function bulkAmendShift(input: { ids: string[]; shift: InspectionShift; reason: string }): Promise<BulkResult> {
  try {
    await requireAdmin()
    const edit = await requireSectionEdit('post-inspections')
    if (!edit.ok) return { error: edit.error }
    if (input.shift !== 'DS' && input.shift !== 'NS') return { error: 'Invalid shift.' }
    const reason = input.reason.trim()
    if (!reason) return { error: 'A reason is required to amend submissions.' }
    const ids = [...new Set(input.ids)].slice(0, MAX_BULK)
    const supabase = await createClient()
    /* eslint-disable @typescript-eslint/no-explicit-any */
    let applied = 0
    const skipped: { id: string; reason: string }[] = []
    for (const id of ids) {
      const { data: row } = await (supabase as any).from('inspection_submissions')
        .select('id, detachment_id, post_id, shift, round_no, inspection_date, filed_at, updated_at, voided_at').eq('id', id).maybeSingle()
      if (!row) { skipped.push({ id, reason: 'not found' }); continue }
      if (row.voided_at) { skipped.push({ id, reason: 'voided' }); continue }
      if (row.shift === input.shift) { skipped.push({ id, reason: 'already on that shift' }); continue }
      const { data: post } = await (supabase as any).from('detachment_posts').select('shift_filter').eq('id', row.post_id).maybeSingle()
      if (post?.shift_filter && post.shift_filter !== 'BOTH' && post.shift_filter !== input.shift) {
        skipped.push({ id, reason: `post only takes ${post.shift_filter}` }); continue
      }
      const recompute = await shiftRecomputeFields(supabase, row.detachment_id, row.filed_at, input.shift)
      const { data: updated, error } = await (supabase as any).from('inspection_submissions')
        .update({ shift: input.shift, status: 'amended', ...recompute })
        .eq('id', id).eq('updated_at', row.updated_at) // optimistic lock
        .select('id')
      if (error) { skipped.push({ id, reason: 'update failed' }); continue }
      // Lock miss (concurrent writer changed updated_at between SELECT and
      // UPDATE) matches 0 rows with no error — report it, don't false-succeed
      // (mirrors the single amendInspectionSubmission's updated.length check).
      if (!updated || updated.length === 0) { skipped.push({ id, reason: 'changed elsewhere' }); continue }
      applied++
      void logAuditEvent({
        action: AUDIT_ACTIONS.post_inspections.amend, resourceType: 'inspection_submissions',
        resourceId: id, metadata: { reason, changed: { shift: { from: row.shift, to: input.shift } }, bulk: true },
      }).catch(() => {})
    }
    /* eslint-enable @typescript-eslint/no-explicit-any */
    revalidatePath(INDEX_PATH)
    return { ok: true, applied, skipped }
  } catch (e) { return fail(e, 'Could not amend the submissions.') }
}
