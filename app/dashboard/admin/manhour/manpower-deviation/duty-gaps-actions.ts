'use server'

import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { requireSectionEdit, requireSectionView } from '@/lib/admin-rbac/require'
import { logAuditEvent, AUDIT_ACTIONS } from '@/lib/audit-log'
import type { ExtensionRow } from './extension-config'
import type { UndertimeRow } from './undertime-config'
import type { UnmannedRow } from './unmanned-config'
import type { DeviationStatus } from './_shared/status'
import {
  parseTimeToHours,
  formatExtensionTimeRange,
  formatUndertimeTimeRange,
  formatUnmannedTimeRange,
} from '@/lib/deviation/format-time-range'
import { validateRecalcInput } from '@/lib/deviation/recalc-validation'
import { isAdminRole, activeRolesOf } from '@/lib/roles'

// Review / audit-approve / bulk-review / recalc do NOT revalidatePath: every
// caller router.refresh()es on success (the queue shell's optimistic runner or
// legacy path, AllStreamsDashboard, ApproveDenyButtons, AuditApproveButton,
// FilterBar), and any revalidatePath in an action makes its response carry a
// SECOND full render of the route (see CLAUDE.md, revalidatePath() trap). No
// server data cache sits under this page. A NEW caller must refresh itself.

const ALREADY_REVIEWED = 'Someone else already reviewed this item — showing its current status.'
// an audit reason needs a letter or digit: whitespace and invisible marks alone are refused, including the Hangul fillers that count as letters but are default-ignorable (the report_review guard trigger applies the same rule)
const LETTER_OR_DIGIT = /[\p{L}\p{N}]/u
const hasAuditReason = (s: string) => LETTER_OR_DIGIT.test(s.replace(/\p{Default_Ignorable_Code_Point}/gu, ''))

// `stale: true` marks "your view is out of date": the caller repaints (probed
// safe refresh) instead of telling the user to refresh by hand. It is set on
// ALREADY_REVIEWED, the bulk drift / concurrent-change answers and the
// audit-approve "no longer denied" answer. The refusals before the write change
// nothing; a bulk concurrent-change answer comes AFTER the update, so the rows
// that were still pending were decided, and they are audited (`partial: true`).
type ReviewResult = { error?: string; stale?: true }
// A bulk stale answer also names the ids that are no longer pending, so the
// caller can drop exactly those from a selection that spans pages and filters.
type BulkReviewResult = ReviewResult & { staleIds?: string[] }

function concurrentChangeText(decided: number): string {
  return decided > 0
    ? `Some rows changed while saving: ${decided} were decided, the rest were already reviewed by someone else. The list has been updated.`
    : 'Rows changed while saving: all were already reviewed by someone else. The list has been updated.'
}

async function requireReviewer() {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return { error: 'Not authenticated' as const, supabase, user: null }
  const { data: profile } = await supabase
    .from('profiles').select('roles, status').eq('id', user.id).single<{ roles: string[]; status: string }>()
  const roles = activeRolesOf(profile)
  if (!roles.includes('sa') && !roles.includes('supervisor') && !isAdminRole(roles)) {
    return { error: 'Not authorised' as const, supabase, user: null }
  }
  // WHICH admin, not merely that they are one. requireReviewer admits SAs and
  // supervisors, so the section axis goes through requireSectionView (which
  // passes non-admins through) rather than a bare canViewSection, which
  // returns false for every non-admin and would lock the portal's own readers out.
  const view = await requireSectionView('manhour')
  if (!view.ok) return { error: 'Not authorised' as const, supabase, user: null }
  return { error: null, supabase, user }
}

export async function reviewExtension(
  extensionId: string,
  decision: 'approved' | 'denied',
  reviewerNotes?: string,
): Promise<ReviewResult> {
  // requireReviewer() is the role-check — it admits SA, supervisor, or admin,
  // so this action legitimately has non-admin callers. requireSectionEdit is
  // the CLASSIFICATION axis on top of it: it returns { ok: true } for every
  // non-admin (SAs/supervisors are unaffected) and only narrows an ADMIN whose
  // classification is read-only here. Key is 'manhour' — every caller of this
  // file sits under /dashboard/admin/manhour/manpower-deviation.
  const { error, supabase, user } = await requireReviewer()
  if (error) return { error }
  if (!user) return { error: 'Not authenticated' }
  const sectionGate = await requireSectionEdit('manhour')
  if (!sectionGate.ok) return { error: sectionGate.error }

  const { error: updErr, data: updated } = await (supabase as any)
    .from('duty_extensions')
    .update({
      review_status:  decision,
      reviewer_id:    user.id,
      reviewed_at:    new Date().toISOString(),
      reviewer_notes: reviewerNotes ?? null,
    })
    .eq('id', extensionId)
    .eq('review_status', 'pending')
    .select('id')

  if (updErr) return { error: updErr.message }
  // Only a still-pending row may be decided: a stale panel or a second reviewer must never overwrite a final decision, and a no-op writes no audit event.
  if (!updated?.length) return { error: ALREADY_REVIEWED, stale: true }

  // Fire-and-forget audit log. logAuditEvent never throws.
  void logAuditEvent({
    action: AUDIT_ACTIONS.deviation.extension.review,
    resourceType: 'duty_extensions',
    resourceId: extensionId,
    metadata: {
      decision,
      hasNotes: !!(reviewerNotes && reviewerNotes.trim()),
    },
  })
  return {}
}

export async function reviewUndertime(
  undertimeId: string,
  decision: 'approved' | 'denied',
  reviewerNotes?: string,
): Promise<ReviewResult> {
  // See reviewExtension for why this pairing and this section key.
  const { error, supabase, user } = await requireReviewer()
  if (error) return { error }
  if (!user) return { error: 'Not authenticated' }
  const sectionGate = await requireSectionEdit('manhour')
  if (!sectionGate.ok) return { error: sectionGate.error }

  const { error: updErr, data: updated } = await (supabase as any)
    .from('undertime_reports')
    .update({
      review_status:  decision,
      reviewer_id:    user.id,
      reviewed_at:    new Date().toISOString(),
      reviewer_notes: reviewerNotes ?? null,
    })
    .eq('id', undertimeId)
    .eq('review_status', 'pending')
    .select('id')

  if (updErr) return { error: updErr.message }
  // Only a still-pending row may be decided: a stale panel or a second reviewer must never overwrite a final decision, and a no-op writes no audit event.
  if (!updated?.length) return { error: ALREADY_REVIEWED, stale: true }

  void logAuditEvent({
    action: AUDIT_ACTIONS.deviation.undertime.review,
    resourceType: 'undertime_reports',
    resourceId: undertimeId,
    metadata: {
      decision,
      hasNotes: !!(reviewerNotes && reviewerNotes.trim()),
    },
  })
  return {}
}

/**
 * Bulk Approve/Deny for duty_extensions. All-or-nothing:
 * - Pre-validates that all `ids` are currently `pending`. If any has drifted
 *   (concurrent update by another admin), aborts with an error before any write.
 * - Single .update().in('id', ids).eq('review_status', 'pending') statement is
 *   atomic at the Postgres level — if the row count doesn't match the input
 *   (another reviewer decided some rows after the pre-check), the rows that were
 *   still pending ARE decided: they are audited (metadata.partial) and the
 *   concurrent-change error says so; the next render shows the actual DB state.
 * - One audit_log row per ID (fire-and-forget) for forensic granularity.
 *   Activity feed collapses consecutive bulk entries by same actor + same
 *   action within a 5s window.
 */
export async function bulkReviewExtensions(
  ids: string[],
  decision: 'approved' | 'denied',
  sharedNote: string,
): Promise<BulkReviewResult> {
  // See reviewExtension for why this pairing and this section key.
  const { error, supabase, user } = await requireReviewer()
  if (error) return { error }
  if (!user) return { error: 'Not authenticated' }
  const sectionGate = await requireSectionEdit('manhour')
  if (!sectionGate.ok) return { error: sectionGate.error }

  if (!ids.length) return { error: 'No items selected.' }
  if (!sharedNote.trim()) return { error: 'Bulk decisions require a shared note.' }

  // Pre-validate: all IDs must be currently 'pending'.
  const { data: currentRows, error: selErr } = await (supabase as any)
    .from('duty_extensions')
    .select('id, review_status')
    .in('id', ids)
  if (selErr) return { error: selErr.message }

  const fetchedCount = currentRows?.length ?? 0
  const driftedIds = (currentRows ?? [])
    .filter((r: { review_status: string }) => r.review_status !== 'pending')
    .map((r: { id: string }) => r.id)
  if (driftedIds.length > 0 || fetchedCount !== ids.length) {
    const missing = ids.length - fetchedCount + driftedIds.length
    // Exactly the ids no longer pending: drifted rows plus rows the SELECT no longer returns. The caller drops these from its selection and keeps the rest.
    const seen = new Set((currentRows ?? []).map((r: { id: string }) => r.id))
    const staleIds: string[] = [...driftedIds, ...ids.filter((id) => !seen.has(id))]
    return { error: `${missing} row(s) are no longer pending — the list has been updated; check the selection and try again.`, stale: true, staleIds }
  }

  // Admin client for predictable behavior regardless of RLS — the user is
  // already authorised via requireReviewer(). Belt-and-suspenders eq() ensures
  // we never flip a row whose status drifted between SELECT and UPDATE.
  const admin = createAdminClient()
  const reviewedAt = new Date().toISOString()
  const { error: updErr, data: updated } = await (admin as any)
    .from('duty_extensions')
    .update({
      review_status:  decision,
      reviewer_id:    user.id,
      reviewed_at:    reviewedAt,
      reviewer_notes: sharedNote.trim(),
    })
    .in('id', ids)
    .eq('review_status', 'pending')
    .select('id')

  if (updErr) return { error: updErr.message }
  if ((updated?.length ?? 0) !== ids.length) {
    // Another reviewer decided some rows between the pre-check and the update: the rows still pending WERE written, so audit them.
    const decidedIds: string[] = (updated ?? []).map((r: { id: string }) => r.id)
    for (const id of decidedIds) {
      void logAuditEvent({
        action: AUDIT_ACTIONS.deviation.extension.bulk_review,
        resourceType: 'duty_extensions',
        resourceId: id,
        metadata: { decision, hasSharedNote: true, batchSize: decidedIds.length, partial: true },
      })
    }
    // Each sent id was decided by this call or by someone else: none is pending any more.
    return { error: concurrentChangeText(decidedIds.length), stale: true, staleIds: ids }
  }

  for (const id of ids) {
    void logAuditEvent({
      action: AUDIT_ACTIONS.deviation.extension.bulk_review,
      resourceType: 'duty_extensions',
      resourceId: id,
      metadata: { decision, hasSharedNote: true, batchSize: ids.length },
    })
  }
  return {}
}

/**
 * Audit-override: denied → audited_approved. Admin only.
 * Preserves the original denial reason in reviewer_notes; populates
 * audit_notes / audited_at / audited_by_user_id separately.
 */
export async function auditApproveExtension(
  extensionId: string,
  auditReason: string,
): Promise<ReviewResult> {
  // See reviewExtension for why this pairing and this section key.
  const { error, supabase, user } = await requireReviewer()
  if (error) return { error }
  if (!user) return { error: 'Not authenticated' }
  const sectionGate = await requireSectionEdit('manhour')
  if (!sectionGate.ok) return { error: sectionGate.error }

  // Admin-only gate (audit override requires admin role).
  const { data: profile } = await supabase
    .from('profiles').select('roles, status').eq('id', user.id).single<{ roles: string[]; status: string }>()
  const isAdmin = isAdminRole(activeRolesOf(profile))
  if (!isAdmin) return { error: 'Audit override requires admin role.' }

  if (!hasAuditReason(auditReason)) return { error: 'Audit reason is required.' }

  // Optimistic update: only flip if currently denied.
  const { data: updated, error: updErr } = await (supabase as any)
    .from('duty_extensions')
    .update({
      review_status:      'audited_approved',
      audit_notes:        auditReason.trim(),
      audited_at:         new Date().toISOString(),
      audited_by_user_id: user.id,
    })
    .eq('id', extensionId)
    .eq('review_status', 'denied')
    .select('id')
    .maybeSingle()

  if (updErr) return { error: updErr.message }
  if (!updated) return { error: 'Row is no longer denied (status changed concurrently) — showing its current status.', stale: true }

  void logAuditEvent({
    action: AUDIT_ACTIONS.deviation.extension.audit_approve,
    resourceType: 'duty_extensions',
    resourceId: extensionId,
    metadata: { hasAuditReason: true },
  })
  return {}
}

// ─── Undertime: bulk + audit-approve ───────────────────────────────────────
// Same pattern as the Extensions equivalents above. Operates on the
// `undertime_reports` table. The per-row reviewUndertime() defined earlier in
// this file stays unchanged.

export async function bulkReviewUndertime(
  ids: string[],
  decision: 'approved' | 'denied',
  sharedNote: string,
): Promise<BulkReviewResult> {
  // See reviewExtension for why this pairing and this section key.
  const { error, supabase, user } = await requireReviewer()
  if (error) return { error }
  if (!user) return { error: 'Not authenticated' }
  const sectionGate = await requireSectionEdit('manhour')
  if (!sectionGate.ok) return { error: sectionGate.error }
  if (!ids.length) return { error: 'No items selected.' }
  if (!sharedNote.trim()) return { error: 'Bulk decisions require a shared note.' }

  const { data: currentRows, error: selErr } = await (supabase as any)
    .from('undertime_reports')
    .select('id, review_status')
    .in('id', ids)
  if (selErr) return { error: selErr.message }

  const fetchedCount = currentRows?.length ?? 0
  const driftedIds = (currentRows ?? [])
    .filter((r: { review_status: string }) => r.review_status !== 'pending')
    .map((r: { id: string }) => r.id)
  if (driftedIds.length > 0 || fetchedCount !== ids.length) {
    const missing = ids.length - fetchedCount + driftedIds.length
    // Exactly the ids no longer pending: drifted rows plus rows the SELECT no longer returns. The caller drops these from its selection and keeps the rest.
    const seen = new Set((currentRows ?? []).map((r: { id: string }) => r.id))
    const staleIds: string[] = [...driftedIds, ...ids.filter((id) => !seen.has(id))]
    return { error: `${missing} row(s) are no longer pending — the list has been updated; check the selection and try again.`, stale: true, staleIds }
  }

  const admin = createAdminClient()
  const { error: updErr, data: updated } = await (admin as any)
    .from('undertime_reports')
    .update({
      review_status:  decision,
      reviewer_id:    user.id,
      reviewed_at:    new Date().toISOString(),
      reviewer_notes: sharedNote.trim(),
    })
    .in('id', ids)
    .eq('review_status', 'pending')
    .select('id')

  if (updErr) return { error: updErr.message }
  if ((updated?.length ?? 0) !== ids.length) {
    // Another reviewer decided some rows between the pre-check and the update: the rows still pending WERE written, so audit them.
    const decidedIds: string[] = (updated ?? []).map((r: { id: string }) => r.id)
    for (const id of decidedIds) {
      void logAuditEvent({
        action: AUDIT_ACTIONS.deviation.undertime.bulk_review,
        resourceType: 'undertime_reports',
        resourceId: id,
        metadata: { decision, hasSharedNote: true, batchSize: decidedIds.length, partial: true },
      })
    }
    // Each sent id was decided by this call or by someone else: none is pending any more.
    return { error: concurrentChangeText(decidedIds.length), stale: true, staleIds: ids }
  }

  for (const id of ids) {
    void logAuditEvent({
      action: AUDIT_ACTIONS.deviation.undertime.bulk_review,
      resourceType: 'undertime_reports',
      resourceId: id,
      metadata: { decision, hasSharedNote: true, batchSize: ids.length },
    })
  }
  return {}
}

export async function auditApproveUndertime(
  undertimeId: string,
  auditReason: string,
): Promise<ReviewResult> {
  // See reviewExtension for why this pairing and this section key.
  const { error, supabase, user } = await requireReviewer()
  if (error) return { error }
  if (!user) return { error: 'Not authenticated' }
  const sectionGate = await requireSectionEdit('manhour')
  if (!sectionGate.ok) return { error: sectionGate.error }

  const { data: profile } = await supabase
    .from('profiles').select('roles, status').eq('id', user.id).single<{ roles: string[]; status: string }>()
  const isAdmin = isAdminRole(activeRolesOf(profile))
  if (!isAdmin) return { error: 'Audit override requires admin role.' }
  if (!hasAuditReason(auditReason)) return { error: 'Audit reason is required.' }

  const { data: updated, error: updErr } = await (supabase as any)
    .from('undertime_reports')
    .update({
      review_status:      'audited_approved',
      audit_notes:        auditReason.trim(),
      audited_at:         new Date().toISOString(),
      audited_by_user_id: user.id,
    })
    .eq('id', undertimeId)
    .eq('review_status', 'denied')
    .select('id')
    .maybeSingle()

  if (updErr) return { error: updErr.message }
  if (!updated) return { error: 'Row is no longer denied (status changed concurrently) — showing its current status.', stale: true }

  void logAuditEvent({
    action: AUDIT_ACTIONS.deviation.undertime.audit_approve,
    resourceType: 'undertime_reports',
    resourceId: undertimeId,
    metadata: { hasAuditReason: true },
  })
  return {}
}

// ─── Unmanned: per-row by id + bulk + audit-approve ────────────────────────
// Pending unmanned_post_reviews rows are materialized in the page loader from
// live-computed gaps (IDOF authorized vs DTR present). Once materialized,
// they're addressable by UUID just like Extensions / Undertime — these
// actions follow the same pattern.

export async function reviewUnmanned(
  unmannedId: string,
  decision: 'approved' | 'denied',
  reviewerNotes?: string,
): Promise<ReviewResult> {
  // See reviewExtension for why this pairing and this section key.
  const { error, supabase, user } = await requireReviewer()
  if (error) return { error }
  if (!user) return { error: 'Not authenticated' }
  const sectionGate = await requireSectionEdit('manhour')
  if (!sectionGate.ok) return { error: sectionGate.error }

  const { error: updErr, data: updated } = await (supabase as any)
    .from('unmanned_post_reviews')
    .update({
      review_status:  decision,
      reviewer_id:    user.id,
      reviewed_at:    new Date().toISOString(),
      reviewer_notes: reviewerNotes ?? null,
    })
    .eq('id', unmannedId)
    .eq('review_status', 'pending')
    .select('id')

  if (updErr) return { error: updErr.message }
  // Only a still-pending row may be decided: a stale panel or a second reviewer must never overwrite a final decision, and a no-op writes no audit event.
  if (!updated?.length) return { error: ALREADY_REVIEWED, stale: true }

  void logAuditEvent({
    action: AUDIT_ACTIONS.deviation.unmanned.review,
    resourceType: 'unmanned_post_reviews',
    resourceId: unmannedId,
    metadata: { decision, hasNotes: !!(reviewerNotes && reviewerNotes.trim()) },
  })
  return {}
}

export async function bulkReviewUnmanned(
  ids: string[],
  decision: 'approved' | 'denied',
  sharedNote: string,
): Promise<BulkReviewResult> {
  // See reviewExtension for why this pairing and this section key.
  const { error, supabase, user } = await requireReviewer()
  if (error) return { error }
  if (!user) return { error: 'Not authenticated' }
  const sectionGate = await requireSectionEdit('manhour')
  if (!sectionGate.ok) return { error: sectionGate.error }
  if (!ids.length) return { error: 'No items selected.' }
  if (!sharedNote.trim()) return { error: 'Bulk decisions require a shared note.' }

  const { data: currentRows, error: selErr } = await (supabase as any)
    .from('unmanned_post_reviews')
    .select('id, review_status')
    .in('id', ids)
  if (selErr) return { error: selErr.message }

  const fetchedCount = currentRows?.length ?? 0
  const driftedIds = (currentRows ?? [])
    .filter((r: { review_status: string }) => r.review_status !== 'pending')
    .map((r: { id: string }) => r.id)
  if (driftedIds.length > 0 || fetchedCount !== ids.length) {
    const missing = ids.length - fetchedCount + driftedIds.length
    // Exactly the ids no longer pending: drifted rows plus rows the SELECT no longer returns. The caller drops these from its selection and keeps the rest.
    const seen = new Set((currentRows ?? []).map((r: { id: string }) => r.id))
    const staleIds: string[] = [...driftedIds, ...ids.filter((id) => !seen.has(id))]
    return { error: `${missing} row(s) are no longer pending — the list has been updated; check the selection and try again.`, stale: true, staleIds }
  }

  const admin = createAdminClient()
  const { error: updErr, data: updated } = await (admin as any)
    .from('unmanned_post_reviews')
    .update({
      review_status:  decision,
      reviewer_id:    user.id,
      reviewed_at:    new Date().toISOString(),
      reviewer_notes: sharedNote.trim(),
    })
    .in('id', ids)
    .eq('review_status', 'pending')
    .select('id')

  if (updErr) return { error: updErr.message }
  if ((updated?.length ?? 0) !== ids.length) {
    // Another reviewer decided some rows between the pre-check and the update: the rows still pending WERE written, so audit them.
    const decidedIds: string[] = (updated ?? []).map((r: { id: string }) => r.id)
    for (const id of decidedIds) {
      void logAuditEvent({
        action: AUDIT_ACTIONS.deviation.unmanned.bulk_review,
        resourceType: 'unmanned_post_reviews',
        resourceId: id,
        metadata: { decision, hasSharedNote: true, batchSize: decidedIds.length, partial: true },
      })
    }
    // Each sent id was decided by this call or by someone else: none is pending any more.
    return { error: concurrentChangeText(decidedIds.length), stale: true, staleIds: ids }
  }

  for (const id of ids) {
    void logAuditEvent({
      action: AUDIT_ACTIONS.deviation.unmanned.bulk_review,
      resourceType: 'unmanned_post_reviews',
      resourceId: id,
      metadata: { decision, hasSharedNote: true, batchSize: ids.length },
    })
  }
  return {}
}

export async function auditApproveUnmanned(
  unmannedId: string,
  auditReason: string,
): Promise<ReviewResult> {
  // See reviewExtension for why this pairing and this section key.
  const { error, supabase, user } = await requireReviewer()
  if (error) return { error }
  if (!user) return { error: 'Not authenticated' }
  const sectionGate = await requireSectionEdit('manhour')
  if (!sectionGate.ok) return { error: sectionGate.error }

  const { data: profile } = await supabase
    .from('profiles').select('roles, status').eq('id', user.id).single<{ roles: string[]; status: string }>()
  const isAdmin = isAdminRole(activeRolesOf(profile))
  if (!isAdmin) return { error: 'Audit override requires admin role.' }
  if (!auditReason.trim()) return { error: 'Audit reason is required.' }

  const { data: updated, error: updErr } = await (supabase as any)
    .from('unmanned_post_reviews')
    .update({
      review_status:      'audited_approved',
      audit_notes:        auditReason.trim(),
      audited_at:         new Date().toISOString(),
      audited_by_user_id: user.id,
    })
    .eq('id', unmannedId)
    .eq('review_status', 'denied')
    .select('id')
    .maybeSingle()

  if (updErr) return { error: updErr.message }
  if (!updated) return { error: 'Row is no longer denied (status changed concurrently) — showing its current status.', stale: true }

  void logAuditEvent({
    action: AUDIT_ACTIONS.deviation.unmanned.audit_approve,
    resourceType: 'unmanned_post_reviews',
    resourceId: unmannedId,
    metadata: { hasAuditReason: true },
  })
  return {}
}

// ─── Detail fetchers — used by the dashboard's UrgentDetailSheet ──────────
// These mirror the projection logic in page.tsx's branch SELECTs but for a
// single id at a time. Kept here (not in the page) so the Sheet can lazily
// fetch on open without page.tsx having to send the full row payload for
// every urgent entry.

async function lookupReviewerName(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  supabase: any,
  reviewerId: string | null,
): Promise<string | null> {
  if (!reviewerId) return null
  const { data } = await supabase
    .from('profiles').select('full_name').eq('id', reviewerId).maybeSingle()
  return data?.full_name ?? null
}

// Heuristic relief lookup. The schema has no relief_guard_id column, so we
// derive: at the same detachment + work_date on the OTHER shift, who was
// present? That guard most likely came in to relieve the extending /
// undertime guard. Returns null when nobody fits (single-shift detachment
// or no DTR entry for the other shift). Caller already gated on
// reliefArrived === true so we only spend the query when it's meaningful.
async function lookupReliefGuardName(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  supabase: any,
  args: { detachmentId: string; workDate: string; shift: 'DS' | 'NS' | '' },
): Promise<string | null> {
  if (!args.detachmentId || !args.shift) return null
  const otherShift = args.shift === 'DS' ? 'NS' : 'DS'
  const { data } = await (supabase as any)
    .from('dtr_entries')
    .select('employees!guard_id(full_name)')
    .eq('detachment_id', args.detachmentId)
    .eq('work_date', args.workDate)
    .eq('shift', otherShift)
    .eq('status', 'present')
    .order('time_in', { ascending: true })
    .limit(1)
    .maybeSingle()
  return data?.employees?.full_name ?? null
}

// Pure helpers — pick first parsed shift time, fallback chain.
function pickEnd(det: { duty_ds_end: string | null; duty_ns_end: string | null } | null, shift: 'DS' | 'NS' | null): number {
  if (shift) {
    const raw = det ? (shift === 'DS' ? det.duty_ds_end : det.duty_ns_end) : null
    return parseTimeToHours(raw) ?? (shift === 'DS' ? 18 : 6)
  }
  return parseTimeToHours(det?.duty_ds_end) ?? parseTimeToHours(det?.duty_ns_end) ?? 18
}
function pickStart(det: { duty_ds_start: string | null; duty_ns_start: string | null } | null, shift: 'DS' | 'NS' | null): number {
  if (shift) {
    const raw = det ? (shift === 'DS' ? det.duty_ds_start : det.duty_ns_start) : null
    return parseTimeToHours(raw) ?? (shift === 'DS' ? 6 : 18)
  }
  return parseTimeToHours(det?.duty_ds_start) ?? parseTimeToHours(det?.duty_ns_start) ?? 6
}

export async function getExtensionRow(id: string): Promise<{ row?: ExtensionRow; error?: string }> {
  const { error, supabase, user } = await requireReviewer()
  if (error) return { error }
  if (!user) return { error: 'Not authenticated' }

  // Main SELECT pulls detachment shift times via embed (no separate query
  // needed for that). DTR shift + reviewer-name lookups run in parallel
  // after this. minutesPastEnd is no longer displayed in the panel — we
  // skip the expensive secondary DTR+detachment computation.
  const { data: r, error: selErr } = await (supabase as any)
    .from('duty_extensions')
    .select(`id, work_date, prescribed_hours, actual_hours, extension_hours, reason,
        relief_arrived, review_status, reviewed_at, reviewer_notes, reviewer_id,
        audit_notes, audited_at, detachment_id, guard_id,
        employees!guard_id(id, full_name, photo_url),
        detachments!detachment_id(id, name, duty_ds_start, duty_ds_end, duty_ns_start, duty_ns_end),
        auditor:profiles!audited_by_user_id(full_name)`)
    .eq('id', id).maybeSingle()
  if (selErr) return { error: selErr.message }
  if (!r) return { error: 'Extension not found.' }

  const guardId = r.employees?.id ?? r.guard_id ?? ''
  const detachmentId = r.detachments?.id ?? r.detachment_id ?? ''
  // Run DTR-shift lookup + reviewer-name lookup in parallel.
  const [dtrRes, reviewerName] = await Promise.all([
    guardId
      ? (supabase as any).from('dtr_entries').select('shift').eq('guard_id', guardId).eq('work_date', r.work_date).maybeSingle()
      : Promise.resolve({ data: null }),
    lookupReviewerName(supabase, r.reviewer_id),
  ])
  const dtrShift = dtrRes.data?.shift
  const shift = dtrShift === 'DS' || dtrShift === 'NS' ? dtrShift : ''
  const shiftKey: 'DS' | 'NS' | null = shift === 'DS' || shift === 'NS' ? shift : null
  const shiftStartHours   = pickStart(r.detachments, shiftKey)
  const scheduledEndHours = pickEnd  (r.detachments, shiftKey)

  // Relief name lookup happens only when the extension says relief
  // actually arrived AND we know the shift (need the OTHER shift to find
  // the relief).
  const reliefGuardName = r.relief_arrived
    ? await lookupReliefGuardName(supabase, { detachmentId, workDate: r.work_date, shift })
    : null

  const row: ExtensionRow = {
    id: r.id,
    guardId,
    guardName: r.employees?.full_name ?? '—',
    guardPhotoUrl: r.employees?.photo_url ?? null,
    detachmentId: r.detachments?.id ?? r.detachment_id ?? '',
    detachmentName: r.detachments?.name ?? '—',
    workDate: r.work_date,
    shift,
    prescribedHours: Number(r.prescribed_hours ?? 0),
    actualHours: Number(r.actual_hours ?? 0),
    extensionHours: Number(r.extension_hours ?? 0),
    reason: r.reason ?? null,
    reliefArrived: !!r.relief_arrived,
    minutesPastEnd: null,  // no longer displayed
    reviewStatus: r.review_status as DeviationStatus,
    reviewedAt: r.reviewed_at ?? null,
    reviewerNotes: r.reviewer_notes ?? null,
    reviewerName,
    auditNotes: r.audit_notes ?? null,
    auditedAt: r.audited_at ?? null,
    auditedByName: r.auditor?.full_name ?? null,
    subtitle: formatExtensionTimeRange({
      workDate: r.work_date,
      shiftStartHours,
      scheduledEndHours,
      extensionHours: Number(r.extension_hours ?? 0),
    }),
    shiftStartHours,
    scheduledEndHours,
    reliefGuardName,
    driftStatus: null,
  }
  return { row }
}

export async function getUndertimeRow(id: string): Promise<{ row?: UndertimeRow; error?: string }> {
  const { error, supabase, user } = await requireReviewer()
  if (error) return { error }
  if (!user) return { error: 'Not authenticated' }

  const { data: r, error: selErr } = await (supabase as any)
    .from('undertime_reports')
    .select(`id, work_date, prescribed_hours, actual_hours, shortage_hours, reason,
        relief_arrived, review_status, reviewed_at, reviewer_notes, reviewer_id,
        audit_notes, audited_at, detachment_id, guard_id,
        employees!guard_id(id, full_name, photo_url),
        detachments!detachment_id(id, name, duty_ds_start, duty_ds_end, duty_ns_start, duty_ns_end),
        auditor:profiles!audited_by_user_id(full_name)`)
    .eq('id', id).maybeSingle()
  if (selErr) return { error: selErr.message }
  if (!r) return { error: 'Undertime entry not found.' }

  const guardId = r.employees?.id ?? r.guard_id ?? ''
  const [dtrRes, reviewerName] = await Promise.all([
    guardId
      ? (supabase as any).from('dtr_entries').select('shift').eq('guard_id', guardId).eq('work_date', r.work_date).maybeSingle()
      : Promise.resolve({ data: null }),
    lookupReviewerName(supabase, r.reviewer_id),
  ])
  const dtrShift = dtrRes.data?.shift
  const shift = dtrShift === 'DS' || dtrShift === 'NS' ? dtrShift : ''
  const shiftKey: 'DS' | 'NS' | null = shift === 'DS' || shift === 'NS' ? shift : null
  const shiftStartHours   = pickStart(r.detachments, shiftKey)
  const scheduledEndHours = pickEnd  (r.detachments, shiftKey)

  const row: UndertimeRow = {
    id: r.id,
    guardId,
    guardName: r.employees?.full_name ?? '—',
    guardPhotoUrl: r.employees?.photo_url ?? null,
    detachmentId: r.detachments?.id ?? r.detachment_id ?? '',
    detachmentName: r.detachments?.name ?? '—',
    workDate: r.work_date,
    shift,
    prescribedHours: Number(r.prescribed_hours ?? 0),
    actualHours: Number(r.actual_hours ?? 0),
    shortageHours: Number(r.shortage_hours ?? 0),
    reason: r.reason ?? null,
    reliefArrived: !!r.relief_arrived,
    reviewStatus: r.review_status as DeviationStatus,
    reviewedAt: r.reviewed_at ?? null,
    reviewerNotes: r.reviewer_notes ?? null,
    reviewerName,
    auditNotes: r.audit_notes ?? null,
    auditedAt: r.audited_at ?? null,
    auditedByName: r.auditor?.full_name ?? null,
    subtitle: formatUndertimeTimeRange({
      workDate: r.work_date,
      shiftStartHours,
      scheduledEndHours,
      shortageHours: Number(r.shortage_hours ?? 0),
    }),
    shiftStartHours,
    scheduledEndHours,
    driftStatus: null,
  }
  return { row }
}

export async function getUnmannedRow(id: string): Promise<{ row?: UnmannedRow; error?: string }> {
  const { error, supabase, user } = await requireReviewer()
  if (error) return { error }
  if (!user) return { error: 'Not authenticated' }

  // Nested embed pulls client name in the same query — no separate clients
  // round-trip. detachments → clients via the client_id FK.
  const { data: r, error: selErr } = await (supabase as any)
    .from('unmanned_post_reviews')
    .select(`id, detachment_id, work_date, shift, expected_count, actual_count,
        review_status, reviewed_at, reviewer_notes, reviewer_id,
        audit_notes, audited_at,
        detachments!detachment_id(id, name, client_id, duty_ds_start, duty_ds_end, duty_ns_start, duty_ns_end, clients(name)),
        auditor:profiles!audited_by_user_id(full_name)`)
    .eq('id', id).maybeSingle()
  if (selErr) return { error: selErr.message }
  if (!r) return { error: 'Unmanned post entry not found.' }

  const reviewerName = await lookupReviewerName(supabase, r.reviewer_id)
  const clientName = r.detachments?.clients?.name ?? ''
  const shiftStartHours = pickStart(r.detachments, r.shift)
  const scheduledEndHours = pickEnd(r.detachments, r.shift)

  const row: UnmannedRow = {
    id: r.id,
    detachmentId: r.detachments?.id ?? r.detachment_id,
    detachmentName: r.detachments?.name ?? '—',
    clientName,
    workDate: r.work_date,
    shift: r.shift,
    expectedCount: Number(r.expected_count ?? 0),
    actualCount: Number(r.actual_count ?? 0),
    reviewStatus: r.review_status as DeviationStatus,
    reviewedAt: r.reviewed_at ?? null,
    reviewerNotes: r.reviewer_notes ?? null,
    reviewerName,
    auditNotes: r.audit_notes ?? null,
    auditedAt: r.audited_at ?? null,
    auditedByName: r.auditor?.full_name ?? null,
    subtitle: formatUnmannedTimeRange({
      workDate: r.work_date,
      shiftStartHours,
      shiftEndHours: scheduledEndHours,
    }),
    shiftStartHours,
    scheduledEndHours,
    driftStatus: null,
  }
  return { row }
}

/**
 * Admin-only backfill: re-derive deviation snapshots for one detachment across
 * a date range. After an IDOF correction the existing dtr_entries flags and
 * duty_extensions/undertime_reports snapshot columns still carry the old
 * prescribed/extension/shortage hours from when the sound-off first fired the
 * trigger. The RPC refreshes those values against the *current* IDOF without
 * touching the source sound-offs.
 *
 * Admin-tier gated (not SA/supervisor): the RPC writes broadly across one
 * detachment, so this is intentionally narrower than the per-row review
 * actions above. Input validation is in `lib/deviation/recalc-validation.ts`
 * so it can be unit-tested without mocking the Supabase client.
 */
export async function recalcDeviations(
  detachmentId: string,
  fromDate: string,
  toDate: string,
): Promise<{ counts?: { dtr: number; ext: number; und: number }; error?: string }> {
  const validation = validateRecalcInput(detachmentId, fromDate, toDate)
  if ('error' in validation) return { error: validation.error }

  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return { error: 'Not authenticated' }

  const { data: profile } = await supabase
    .from('profiles').select('roles, status').eq('id', user.id).single<{ roles: string[]; status: string }>()
  if (!isAdminRole(activeRolesOf(profile))) {
    return { error: 'Admin role required.' }
  }
  // The role check above is admin-tier-only (see the function doc); the
  // classification axis still narrows WHICH admin. Same pairing as
  // reviewExtension, just against a bespoke role gate instead of
  // requireReviewer() since SAs/supervisors are deliberately excluded here.
  const sectionGate = await requireSectionEdit('manhour')
  if (!sectionGate.ok) return { error: sectionGate.error }

  // Service-role admin client: recalc_deviations_for_detachment does no
  // internal identity check and its `authenticated` EXECUTE grant is revoked,
  // so a signed-in guard can't POST /rest/v1/rpc/* straight past the two gates
  // above. Same pairing as snapshotNow() in deployment/demand/actions.ts. The
  // session client stays the reader for auth/profile above; only the write
  // moves.
  const { data, error: rpcErr } = await (createAdminClient() as any).rpc(
    'recalc_deviations_for_detachment',
    { p_detachment_id: detachmentId, p_from_date: fromDate, p_to_date: toDate },
  )
  if (rpcErr) return { error: rpcErr.message }

  // RPC returns SETOF (single row): pick first element if response is an array.
  const row = Array.isArray(data) ? data[0] : data
  const counts = {
    dtr: Number(row?.dtr_updated ?? 0),
    ext: Number(row?.ext_updated ?? 0),
    und: Number(row?.und_updated ?? 0),
  }

  void logAuditEvent({
    action: AUDIT_ACTIONS.deviation.recalc,
    resourceType: 'detachments',
    resourceId: detachmentId,
    metadata: { from: fromDate, to: toDate, ...counts },
  })
  return { counts }
}
