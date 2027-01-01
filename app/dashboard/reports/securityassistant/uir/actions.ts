'use server'

import { revalidatePath } from 'next/cache'
import { after } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { requireSaOrAdmin, assertSaUirAccess } from '@/lib/auth'
import { requireSectionEdit, requireSectionView } from '@/lib/admin-rbac/require'
import type { UirReviewStatus } from '@/types/reports'
import {
  resolveUirSqlOrder, phtDayStart, phtDayEnd,
  type UirStatus, type UirSortKey, type SortDir,
} from '@/lib/uir/queue-filters'
import { BULK_CAP, buildUirStatusPatch, partitionUirBulk, updateUirsOneStatementEach } from '@/lib/uir/bulk'
import { resolveClientUirScopeChecked } from '@/lib/uir/scope'
import { ownScopeOfPage, isUirInOwnRowScope, UIR_OUTSIDE_YOUR_SITES } from '@/lib/uir/row-scope'
import { UIR_SECTIONS, type UirSectionKey } from '@/lib/uir/sections'
import { selectInChunks } from '@/lib/supabase/chunked-in'
import { isHeadSelfPick, loadPickedSaSites, loadPickedSiteNarrowing } from '@/lib/uir/store-detachments'
import { logAuditEvent, AUDIT_ACTIONS } from '@/lib/audit-log'
import { partitionReassign, buildReassignPatch, REASSIGN_CAP } from '@/lib/reports/reassign'
import { notifyAdmins } from '@/lib/notifications/admin-notify'
import { phtLocalToIso } from '@/lib/datetime/pht'
import { assertCanEditUir } from '@/lib/reports/edit-gates'
import { UIR_NARRATIVE_FIELDS } from '@/lib/reports/narrative-fields'
import { kickPrep, recordApprovalChoice, type ApprovalChoice } from '@/lib/mcdo-form/approval'
import { MCDO_STATUSES, type McdoStatus } from '@/lib/mcdo-form/types'
import { reviewHint } from '@/lib/ai-grammar/review-hint'
import { listUirAiPendingIds } from '@/lib/ai-grammar/pending'
import { buildNarrativePatch } from '@/lib/reports/narrative-patch'
import {
  UIR_NARRATIVE_SELECT, explainZeroRowUpdate, pickNarrative, type NarrativeSaveResult,
} from '@/lib/reports/narrative-save'

const BASE = '/dashboard/reports/securityassistant/uir'

/** Fixed text for every way "select all matching" can fail while the AI suggestions filter is on. */
const AI_FILTER_ERROR = "Couldn't load the AI suggestions filter. Try again."

/**
 * A review decision moves a UIR between the Queue and Approved tabs of
 * whichever client section owns it. The action can't cheaply tell which client
 * that is, and both sections are cheap to revalidate, so refresh every one —
 * missing the right section is the failure that shows a stale row.
 */
function revalidateUirSections(): void {
  for (const section of Object.values(UIR_SECTIONS)) {
    revalidatePath(section.basePath)
    revalidatePath(`${section.basePath}/approved`)
    revalidatePath(`${section.basePath}/compliance`)
  }
}

export async function updateUir(
  id: string,
  _prevState: NarrativeSaveResult,
  formData: FormData,
): Promise<NarrativeSaveResult> {
  // Role + scope (requireSaOrAdmin + assertSaUirAccess) + classification
  // (requireSectionEdit 'reports-sa') — see lib/reports/edit-gates.ts.
  const g = await assertCanEditUir(id)
  if (!g.ok) return { error: g.error }

  const np = buildNarrativePatch(formData, UIR_NARRATIVE_FIELDS)
  if (!np.ok) return { error: np.error }

  const supabase = await createClient()
  const patch: Record<string, unknown> = {
    // The form posts a PHT wall-clock ("YYYY-MM-DDTHH:mm"). Anchor it to +08:00
    // — an unlabelled value lands in the timestamptz column as UTC, i.e. 8h
    // late. Idempotent; `?? undefined` keeps "blank leaves the column alone".
    incident_date: phtLocalToIso(formData.get('incident_date') as string) ?? undefined,
    risk_category: (formData.get('risk_category') as string) || null,
    incident_type: (formData.get('incident_type') as string) || null,
    // UIR when_text is a datetime value, not narrative prose — unchanged semantics.
    when_text: (formData.get('when_text') as string) || null,
    agency_notified: formData.get('agency_notified') === 'on',
    guard_controllable: formData.get('guard_controllable') === 'on',
    // Present-only: the stacked editor has no email-recipients control and used
    // to null this column on every save.
    ...(formData.has('email_recipients')
      ? { email_recipients: (formData.get('email_recipients') as string) || null }
      : {}),
    reviewer_notes: (formData.get('reviewer_notes') as string) || null,
    // Narrative columns: only the ones the user changed (spec §5.2).
    ...np.changed,
  }
  Object.keys(patch).forEach((k) => patch[k] === undefined && delete patch[k])

  let q = (supabase as any).from('guard_uirs').update(patch as never).eq('id', id).is('deleted_at', null)
  if (np.expectedRev !== null) q = q.eq('narrative_rev', np.expectedRev)
  const { data, error } = await q.select(UIR_NARRATIVE_SELECT)
  if (error) return { error: error.message }
  const row = (data as Record<string, unknown>[] | null)?.[0]
  if (!row) return { error: await explainZeroRowUpdate(supabase, 'guard_uirs', id, np.expectedRev) }

  revalidatePath(`${BASE}/${id}`)
  return {
    success: true,
    narrativeRev: Number(row.narrative_rev),
    narrative: pickNarrative(row, UIR_NARRATIVE_FIELDS),
  }
}

/**
 * The approve step's McDo choice from the form: a known status and/or a non-blank McDo type. Anything else is ignored (rule
 * default), never an error: approval is not blocked by these fields. The type is checked against the live form choices
 * where it is recorded (recordApprovalChoice).
 */
function readMcdoChoice(formData: FormData | undefined): ApprovalChoice {
  const status = (formData?.get('mcdo_status') as string | null)?.trim() ?? ''
  const type = (formData?.get('mcdo_type') as string | null)?.trim() ?? ''
  return {
    status: (MCDO_STATUSES as readonly string[]).includes(status) ? (status as McdoStatus) : null,
    mcdoType: type || null,
  }
}

/**
 * After an approval: write the SA's McDo choice onto the send rows (inside their 60 s ready_at window), then prepare ONLY
 * these rows after the response (classify + AI, no sending; the cron sends). Neither step can fail the approval.
 */
async function afterApproval(ids: string[], choice: ApprovalChoice, actorId: string, startedAt: number): Promise<void> {
  if (ids.length === 0) return
  // The kick classifies without waiting for ready_at, so it only takes ids whose choice is written; the rest wait for the cron.
  let kickIds = ids
  try {
    const recorded = await recordApprovalChoice(ids, choice, actorId)
    const failed = new Set(recorded?.failed ?? [])
    kickIds = ids.filter((id) => !failed.has(id))
  } catch (error) {
    console.error('[uir] McDo approval choice failed', { error })
    kickIds = []
  }
  if (kickIds.length === 0) return
  try {
    after(() => kickPrep(kickIds, startedAt))
  } catch (error) {
    // Outside a request scope there is no after(); the next cron run prepares the rows instead.
    console.error('[uir] McDo prep kick not scheduled', { error })
  }
}

const SET_STATUS_MAX_ATTEMPTS = 3
const SET_STATUS_CONFLICT = 'This report changed while you were deciding. Reload it and try again.'

const SINGLE_ACTION_BY_STATUS: Record<UirReviewStatus, string> = {
  approved: AUDIT_ACTIONS.uir.approve,
  for_revision: AUDIT_ACTIONS.uir.revise,
  rejected: AUDIT_ACTIONS.uir.reject,
  pending: AUDIT_ACTIONS.uir.return_to_pending,
}

export async function setUirStatus(
  id: string,
  newStatus: UirReviewStatus,
  formData?: FormData,
): Promise<{ error?: string; success?: boolean }> {
  const startedAt = Date.now()
  const access = await requireSaOrAdmin()
  const supabase = await createClient()

  const { data: existing } = await (supabase as any)
    .from('guard_uirs').select('store_id, detachment_id, review_status').eq('id', id).is('deleted_at', null).maybeSingle() as { data: { store_id: string | null; detachment_id: string | null; review_status: string } | null }
  if (!existing) return { error: 'UIR not found.' }
  // Write gate = the OWN row scope (a covered-site row filed from an own store passes assertSaUirAccess's store arm: R1-F1).
  if (!isUirInOwnRowScope(access, existing.store_id, existing.detachment_id)) {
    return { error: assertSaUirAccess(access, existing.store_id, existing.detachment_id) ? UIR_OUTSIDE_YOUR_SITES : 'Access denied for this UIR.' }
  }
  // See updateUir for why this pairing and this section key.
  const gate = await requireSectionEdit('reports-sa')
  if (!gate.ok) return { error: gate.error }

  const now = new Date().toISOString()
  const built = buildUirStatusPatch(newStatus, access.userId, {
    now,
    reviewerNotes: (formData?.get('reviewer_notes') as string | null) ?? null,
    rejectionReason: (formData?.get('rejection_reason') as string | null) ?? null,
  })
  if (built.error) return { error: built.error }

  // Compare-and-set: every write is conditional on the status this request read,
  // so a decision never overwrites one it did not see, and the audit row's
  // `from` is the status the winning update actually matched. A miss re-reads:
  // if the STATUS moved (another reviewer decided between our read and write, or
  // the row is gone) we stop with the conflict message — no write, no audit — so
  // their decision stands and the reviewer re-checks it. Only a miss with the
  // status unchanged (some other column moved the row) is retried, up to
  // SET_STATUS_MAX_ATTEMPTS attempts, and we give up rather than write blind.
  let seen = existing.review_status
  let transitionedFrom: string | null = null
  let written = false
  for (let attempt = 1; attempt <= SET_STATUS_MAX_ATTEMPTS && !written; attempt++) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data: hit, error } = await (supabase as any)
      .from('guard_uirs').update(built.patch as never).eq('id', id).eq('review_status', seen).is('deleted_at', null).select('id') as {
        data: { id: string }[] | null; error: { message: string } | null
      }
    if (error) return { error: error.message }
    if (hit && hit.length > 0) {
      written = true
      // A same-status write (reviewer notes etc.) is not a transition: no audit row.
      if (seen !== newStatus) transitionedFrom = seen
      break
    }
    if (attempt === SET_STATUS_MAX_ATTEMPTS) break
    const { data: again } = await (supabase as any)
      .from('guard_uirs').select('review_status').eq('id', id).is('deleted_at', null).maybeSingle() as { data: { review_status: string } | null }
    if (!again) return { error: 'UIR not found.' }
    if (again.review_status !== existing.review_status) return { error: SET_STATUS_CONFLICT }
    seen = again.review_status
  }
  if (!written) return { error: SET_STATUS_CONFLICT }

  if (transitionedFrom !== null) {
    try {
      await logAuditEvent({
        action: SINGLE_ACTION_BY_STATUS[newStatus],
        resourceType: 'guard_uir',
        resourceId: id,
        metadata: { from: transitionedFrom, to: newStatus },
      })
    } catch { /* an audit failure never fails the decision */ }
  }

  if (newStatus === 'approved') await afterApproval([id], readMcdoChoice(formData), access.userId, startedAt)

  revalidateUirSections()
  revalidatePath(`${BASE}/${id}`)
  return { success: true }
}

// Typed wrappers for useActionState
export async function approveUirAction(
  id: string,
  _prev: { error?: string; success?: boolean },
  formData: FormData,
) {
  return setUirStatus(id, 'approved', formData)
}

export async function reviseUirAction(
  id: string,
  _prev: { error?: string; success?: boolean },
  formData: FormData,
) {
  return setUirStatus(id, 'for_revision', formData)
}

export async function rejectUirAction(
  id: string,
  _prev: { error?: string; success?: boolean },
  formData: FormData,
) {
  return setUirStatus(id, 'rejected', formData)
}

export async function returnToPendingUirAction(
  id: string,
  _prev: { error?: string; success?: boolean },
  formData: FormData,
) {
  return setUirStatus(id, 'pending', formData)
}

const BULK_ACTION_BY_STATUS: Record<UirReviewStatus, string> = {
  approved: AUDIT_ACTIONS.uir.bulk_approve,
  for_revision: AUDIT_ACTIONS.uir.bulk_revise,
  rejected: AUDIT_ACTIONS.uir.bulk_reject,
  pending: AUDIT_ACTIONS.uir.bulk_return,
}

/**
 * Apply one status change to many UIRs. Re-reads each row's current state and
 * skips rows the caller can't access or whose status no longer permits the
 * transition (stale/missing rows count as skipped). Reject requires a reason.
 */
export async function setUirStatusBulk(
  ids: string[],
  status: UirReviewStatus,
  opts?: { reviewerNotes?: string | null; rejectionReason?: string | null; mcdoStatus?: McdoStatus | null },
): Promise<{ updated: number; skipped: number; updatedIds: string[]; error?: string }> {
  const startedAt = Date.now()
  const access = await requireSaOrAdmin()
  // See updateUir for why this pairing and this section key.
  const gate = await requireSectionEdit('reports-sa')
  if (!gate.ok) return { updated: 0, skipped: 0, updatedIds: [], error: gate.error }
  if (ids.length === 0) return { updated: 0, skipped: 0, updatedIds: [] }
  if (ids.length > BULK_CAP) return { updated: 0, skipped: 0, updatedIds: [], error: `Too many selected (max ${BULK_CAP}).` }
  const supabase = await createClient()

  const now = new Date().toISOString()
  const built = buildUirStatusPatch(status, access.userId, {
    now,
    reviewerNotes: opts?.reviewerNotes ?? null,
    rejectionReason: opts?.rejectionReason ?? null,
  })
  if (built.error) return { updated: 0, skipped: 0, updatedIds: [], error: built.error }

  // Re-read current state in chunks (avoids the >100-UUID .in() URL-truncation trap).
  const rows = await selectInChunks<{ id: string; store_id: string | null; detachment_id: string | null; review_status: string }>(
    ids,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (chunk) => (supabase as any)
      .from('guard_uirs')
      .select('id, store_id, detachment_id, review_status')
      .in('id', chunk)
      .is('deleted_at', null),
  )

  const { updatable } = partitionUirBulk(rows, status, (s, d) => isUirInOwnRowScope(access, s, d))

  // Write in chunks; on the first chunk error we stop. Each write is conditional on deleted_at IS NULL (a row soft-deleted
  // since the read above takes no decision) and the counts come from the rows the UPDATE actually returned, so a skipped
  // row is neither counted nor audited.
  // ONE id per statement, ascending, in waves of 8 (lib/uir/bulk.ts): a multi-row UPDATE of a watched column would take its row locks in
  // heap-scan order before the McDo sync runs and could cross the mapping save's ascending order (McDo lock order plan, R-h(2)).
  const written = await updateUirsOneStatementEach(updatable, async (id) => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data: hit, error } = await (supabase as any).from('guard_uirs').update(built.patch as never).eq('id', id).is('deleted_at', null).select('id') as {
      data: { id: string }[] | null; error: { message: string } | null
    }
    return { value: (hit ?? []).length > 0, error }
  })
  const updatedIds = written.done.filter((d) => d.value).map((d) => d.id)
  const writeError: string | undefined = written.error?.message

  const updated = updatedIds.length
  const skipped = ids.length - updated

  if (updated > 0) {
    await logAuditEvent({
      action: BULK_ACTION_BY_STATUS[status],
      resourceType: 'guard_uir',
      metadata: { count: updated, status, ids: updatedIds.slice(0, BULK_CAP) },
    })
  }

  if (status === 'approved') {
    const mcdoStatus = opts?.mcdoStatus && (MCDO_STATUSES as readonly string[]).includes(opts.mcdoStatus) ? opts.mcdoStatus : null
    await afterApproval(updatedIds, { status: mcdoStatus, mcdoType: null }, access.userId, startedAt)
  }

  revalidateUirSections()
  return { updated, skipped, updatedIds, error: writeError }
}

/**
 * Ids of every UIR matching the queue's current scope + filters for one status
 * section, capped at BULK_CAP — backs "Select all N matching".
 *
 * Runs through the SAME `uir_queue_section` RPC the queue renders from
 * (page.tsx fetchSection), so the selected set equals the displayed set by
 * construction rather than by keeping two hand-written query builders in sync.
 *
 * This used to inline the scope as a PostgREST `.or()` string —
 * `store_id.in.(…),detachment_id.in.(…)`. For an admin on McDonald's that is
 * 115 store + 223 detachment UUIDs (~13KB once encoded), which overruns the
 * query string: the request was truncated and the filter silently applied to
 * only part of the scope, so "Select all N matching" selected from a partial
 * id list with no error. The RPC takes both id sets as `uuid[]` POST-body
 * params, so there is no URL to overrun.
 *
 * `filters.ai` (Pending section only) is the queue's "AI suggestions" filter. It is NEVER trusted as a gate: the
 * action re-checks `reviewHint('uir_review')` itself and recomputes the id set server-side, which then rides on
 * `p_only_ids` (narrowing the scope, never widening it). Any failure, or a hint that is false while the client says
 * `ai: true`, returns an error and NO ids — never the unfiltered list, because a bulk action on rows the user did not
 * see filtered is the worst outcome. Unfiltered ids come back only when `ai` is not true.
 */
export async function getUirSectionIds(
  status: UirStatus,
  filters: {
    from?: string; to?: string; storeId?: string; saId?: string; guard?: string
    sort?: UirSortKey; dir?: SortDir
    ai?: boolean
  },
  sectionKey: UirSectionKey,
): Promise<{ ids: string[]; capped: boolean; total: number; error?: string }> {
  const access = await requireSaOrAdmin()
  const view = await requireSectionView('reports-sa')
  if (!view.ok) return { ids: [], capped: false, total: 0, error: view.error }
  const supabase = await createClient()
  const section = UIR_SECTIONS[sectionKey]
  if (!section) return { ids: [], capped: false, total: 0, error: 'Unknown UIR section.' }
  // Fail CLOSED: a failed lookup must not become "no client restriction" (and no ids are returned).
  const scopeRes = await resolveClientUirScopeChecked(supabase, access, section.clientName)
  if (!scopeRes.ok) return { ids: [], capped: false, total: 0, error: 'Could not load the full match list.' }
  const scope = scopeRes.scope

  let effStoreIds = scope.storeIds
  let effDetIds = scope.detachmentIds
  // A head SA picking THEMSELF keeps the head client's sites: scope.storeIds / detachmentIds are already own ∪ head (lib/auth.ts), so no narrowing.
  if (filters.saId && !isHeadSelfPick(access, filters.saId)) {
    // One read of the SA's full site set (assigned stores + supervised detachments + the parent of each assigned store, as lib/auth.ts folds them): the SAME set
    // as the queue's own scope (QueueSection). A row with a detachment is judged by that detachment alone (migration G). Filtered in scope order.
    const picked = await loadPickedSaSites(supabase, filters.saId)
    const pStores = new Set(picked.storeIds)
    const pDets = new Set(picked.detachmentIds)
    effStoreIds = scope.storeIds.filter((id) => pStores.has(id))
    effDetIds = scope.detachmentIds.filter((id) => pDets.has(id))
  }

  // The store pick narrows the same way as the queue's own reads. Fail CLOSED: a failed read must not select across every site.
  try {
    const sitePick = await loadPickedSiteNarrowing(supabase, filters.storeId)
    effStoreIds = sitePick.stores(effStoreIds)
    effDetIds = sitePick.detachments(effDetIds)
  } catch (error) {
    console.error('[getUirSectionIds] picked site read failed', { error })
    return { ids: [], capped: false, total: 0, error: 'Could not load the full match list.' }
  }

  // The "AI suggestions" id set (Pending only): fail CLOSED with a fixed message and no ids.
  let onlyIds: string[] | undefined
  if (filters.ai === true && status === 'pending') {
    const hinted = await reviewHint('uir_review')
    const set = hinted ? await listUirAiPendingIds({ storeIds: effStoreIds, detachmentIds: effDetIds }) : null
    if (!set || !set.ok) return { ids: [], capped: false, total: 0, error: AI_FILTER_ERROR }
    if (set.ids.length === 0) return { ids: [], capped: false, total: 0 }
    onlyIds = set.ids
  }

  // Same order the queue is currently showing, so "the first BULK_CAP of N"
  // means the first BULK_CAP the user can actually see. (This previously
  // hardcoded the per-status date column descending, so selecting under any
  // other sort grabbed a different BULK_CAP than the ones on screen.)
  const order = resolveUirSqlOrder(status, filters.sort, filters.dir ?? 'desc')

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data, error } = await (supabase as any).rpc('uir_queue_section', {
    p_store_ids: effStoreIds,
    p_detachment_ids: effDetIds,
    p_status: status,
    p_store_id: null,
    p_guard: filters.guard || null,
    p_from: filters.from ? phtDayStart(filters.from) : null,
    p_to: filters.to ? phtDayEnd(filters.to) : null,
    p_order_col: order.col,
    p_order_asc: order.ascending,
    p_page: 1,
    p_page_size: BULK_CAP,
    ...(onlyIds ? { p_only_ids: onlyIds } : {}),
  })

  if (error) {
    console.error('[getUirSectionIds] uir_queue_section failed', { error })
    return { ids: [], capped: false, total: 0, error: onlyIds ? AI_FILTER_ERROR : 'Could not load the full match list.' }
  }

  // total_count rides on each returned row (window count over the full
  // filtered set, not the BULK_CAP page).
  const rows = (data ?? []) as Array<{ id: string; store_id: string | null; detachment_id: string | null; total_count: number | string }>
  const rawTotal = rows.length > 0 ? Number(rows[0].total_count) : 0
  // Own row scope only (#2171): the store array also matches a covered-detachment UIR filed from one of the viewer's own stores,
  // a row readable through a coverage window alone (view-only, never decided). Drop it from the ids and from the total.
  const { own, total } = ownScopeOfPage(access, rows, rawTotal)
  const ids = own.map((r) => r.id)
  return { ids, capped: rawTotal > BULK_CAP, total }
}

/**
 * Reassign the detachment of selected UIRs (bulk + single-row via a 1-element
 * array). Admin-only: reassignment changes which SAs can see the report.
 * Re-reads current state, skips no-ops, chunks writes ≤50, writes one audit row.
 */
export async function reassignUirs(
  ids: string[],
  target: { detachmentId: string },
): Promise<{ updated: number; skipped: number; updatedIds: string[]; error?: string }> {
  const access = await requireSaOrAdmin()
  if (!access.isAdmin) return { updated: 0, skipped: 0, updatedIds: [], error: 'Admin access required to reassign.' }
  // See updateUir for why this pairing and this section key.
  const gate = await requireSectionEdit('reports-sa')
  if (!gate.ok) return { updated: 0, skipped: 0, updatedIds: [], error: gate.error }
  if (ids.length === 0) return { updated: 0, skipped: 0, updatedIds: [] }
  if (ids.length > REASSIGN_CAP) return { updated: 0, skipped: 0, updatedIds: [], error: `Too many selected (max ${REASSIGN_CAP}).` }
  if (!target.detachmentId) return { updated: 0, skipped: 0, updatedIds: [], error: 'Pick a detachment.' }

  const supabase = await createClient()
  const rows = await selectInChunks<{ id: string; detachment_id: string | null }>(
    ids,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (chunk) => (supabase as any)
      .from('guard_uirs')
      .select('id, detachment_id')
      .in('id', chunk)
      .is('deleted_at', null),
  )

  const { changedIds } = partitionReassign(rows, { detachmentId: target.detachmentId })
  const patch = buildReassignPatch({ detachmentId: target.detachmentId })

  // ONE id per statement, ascending, in waves of 8 (lib/uir/bulk.ts; detachment_id is a watched field, McDo lock order plan R-h(2)).
  const written = await updateUirsOneStatementEach(changedIds, async (id) => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { error } = await (supabase as any).from('guard_uirs').update(patch as never).eq('id', id) as { error: { message: string } | null }
    return { value: true, error }
  })
  const updatedIds = written.done.map((d) => d.id)
  const updated = updatedIds.length
  const writeError: string | undefined = written.error?.message
  const skipped = ids.length - updated

  if (updated > 0) {
    await logAuditEvent({
      action: AUDIT_ACTIONS.uir.reassign,
      resourceType: 'guard_uir',
      metadata: { count: updated, detachment_id: target.detachmentId, ids: updatedIds.slice(0, REASSIGN_CAP) },
    })
    // Fire-and-forget admin-inbox broadcast. NOTE: admin_notifications has no
    // per-recipient targeting (Phase 1), so the in-app row is visible to ALL admins
    // via RLS — it is NOT scoped to the gaining detachment. The registry row's
    // `audience` jsonb only scopes the email channel (not enabled for this kind).
    // The detachment_id passed here is for deep-link context, not audience scoping.
    // Fire-and-forget: a notify failure must not block the successful reassign.
    notifyAdmins(
      {
        allFailed: 'queue',
        type: 'report.reassigned',
        priority: 'medium',
        detachmentId: target.detachmentId,
        resourceType: 'guard_uir',
        title: `${updated} UIR${updated === 1 ? '' : 's'} reassigned to your detachment`,
        body: `${updated} Untoward Incident Report${updated === 1 ? ' was' : 's were'} reassigned to your detachment.`,
        payload: { count: updated, kind: 'uir' },
      },
      { detachmentId: target.detachmentId },
    ).catch((err) => console.error('[reassignUirs] notify failed', err))
  }

  revalidateUirSections()
  return { updated, skipped, updatedIds, error: writeError }
}
