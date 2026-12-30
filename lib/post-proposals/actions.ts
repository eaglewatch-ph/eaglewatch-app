'use server'
// lib/post-proposals/actions.ts
//
// Server actions for the post-proposals workflow (PR1, admin side + the
// supervisor-callable draft/submit/withdraw/reopen four — PR2 mounts the
// supervisor-portal UI on top of these same actions, so they are authored
// once here rather than split across PRs).
//
// Every export is its own directly-callable POST endpoint (checked by
// `npm run lint:authz`) — see the gate table below.
//
//   saveProposalDraft / submitProposal / withdrawProposal / reopenFromRejected
//     requireSupervisorOrAdmin() + hasSupervisorCoverage(detachmentId, todayPHT())
//     — never requireSectionEdit alone (it passes every non-admin).
//   linkProposalIdof / approveProposal / rejectProposal / bulkApproveProposals
//   / applyProposalChanges
//     requireAdminSectionEdit('clients', <label>) — detachment_post_proposals
//     RLS is admin-or-scoped-supervisor, but these are review-authority
//     decisions, not the filer's own draft, so they are admin-only regardless
//     of RLS (mirrors approveAugmentation's reasoning).
//
// approveProposal / rejectProposal call the SECURITY DEFINER RPCs via
// createAdminClient() (they are granted to service_role only). Every other
// write here goes through the RLS-scoped createClient() — RLS on
// detachment_post_proposals / _items does the real scoping for the
// supervisor-callable four.

import { revalidatePath } from 'next/cache'
import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { requireAdminSectionEdit } from '@/lib/admin-rbac/require'
import { requireSupervisorOrAdmin } from '@/lib/auth'
import { hasSupervisorCoverage } from '@/lib/dar-scope'
import { todayPHT } from '@/lib/datetime/pht'
import { gate, rateLimitError } from '@/lib/rate-limit/wrap'
import { logAuditEvent, AUDIT_ACTIONS } from '@/lib/audit-log'
import { validateProposal } from './validate'
import { evaluateGate, describeCell } from './gate'
import {
  LIVE_POST_COLUMNS, getLatestRejected, getProposal, mapProposalItemRows, listClonableDetachments, listTemplates,
  emitProposalFiled, emitProposalReviewed,
} from './read'
import type { LivePost, ProposalItem } from './types'
import type { IdofEntry } from '@/types/master-lists'
import { CloneError, prepareClone, readClonePosts, resolveCloneAreas, type CloneSource, type CloneTargetVersion } from './clone'
import { cloneItems, refreshReopenedItems } from './seed'
import { applyItemsToPosts } from './apply-preview'
import { DAR_ON_NO_POSTS_TEXT, ENABLE_DAR_NO_POSTS_TEXT, leavesDarWithoutPosts } from './dar-posts'

type Result<T = undefined> = { ok: true; data: T } | { ok: false; error: string }

const POSTS_PATH = (detachmentId: string) => `/dashboard/admin/clients/detachments/${detachmentId}/posts`
const QUEUE_PATH = '/dashboard/admin/clients/idof/post-proposals'
const DAR_DASHBOARD_PATH = '/dashboard/admin/manhour/dar'
const SUPERVISOR_DAILY_REPORTS_PATH = '/dashboard/supervisors-portal/daily-reports'

/**
 * Re-thrown so redirect() (used by nothing directly in this file today, but
 * by helpers a future edit might call transitively) keeps working instead of
 * being swallowed into a generic error string. Same shape as every other
 * 'use server' module in this codebase that wraps its body in try/catch
 * (e.g. lib/ias/correction-actions.ts).
 */
function isNextRedirect(e: unknown): boolean {
  if (!e || typeof e !== 'object' || !('digest' in e)) return false
  const d = (e as { digest?: unknown }).digest
  return typeof d === 'string' && (d.startsWith('NEXT_REDIRECT') || d === 'NEXT_NOT_FOUND')
}

/**
 * Maps a supabase-js RPC error to a short, actionable message. Reads the
 * SQLSTATE from `error.code`, never string-matches the message.
 *
 *   EWT01 — apply_post_proposal's optimistic lock (a live post changed since
 *           the proposal was captured). NOT 40001: that SQLSTATE is
 *           serialization_failure, which PostgREST retries unboundedly and
 *           caused a six-day production incident here (see
 *           20260911090000_dar_save_entry_conflict_without_rollback.sql and
 *           the RPC's own comment). EWT01 is the house code for "business
 *           rule, do not retry."
 *   P0001 — the RPC's own RAISE EXCEPTION, already human-readable (e.g.
 *           "Sat DS: 9 permanent posts vs 8 authorized by IDOF"). Strip a
 *           leading "P0001:" prefix if the driver left one on the message.
 *   anything else — a short generic message; never a stack trace or a raw uuid.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function friendlyRpcError(error: any, staleText?: string): string {
  if (!error) return 'Could not complete this action. Please try again.'
  const code = error.code ?? ''
  if (code === 'EWT01') {
    return staleText ?? 'A post in this request was changed by someone else after the request was made, so it was not approved. Ask the filer to withdraw it, use Revert or Undo on each post they changed or deactivated, make those changes again and send it.'
  }
  if (code === 'P0001') {
    const msg = String(error.message ?? '').replace(/^P0001:\s*/, '').trim()
    return msg || 'This proposal could not be approved as written.'
  }
  console.error('[post-proposals] rpc error', { code, message: error.message })
  return 'Could not complete this action. Please try again.'
}

// The emit* stubs deliberately live in read.ts, NOT here. Every `export` from a 'use server'
// module compiles into its own POST endpoint that anyone with a session can call directly, and
// these two carry no authorization gate because they have nothing to authorize *yet*. PR2 fills
// them with notification fan-out — at which point an exported, ungated version would let any
// signed-in user spray notifications at the deployment admins. lint:authz does not flag them
// (they contain no write of their own), so the file boundary is the thing keeping them safe.

// =======================================================================
// Supervisor-callable four
// =======================================================================

/** `unconfirmed`: the write may have committed although the answer is an error (the RPC's reply was lost or unreadable). The editor keeps such a save to
 *  recognise the refreshed draft; a definite error (a conflict, not assigned, rate limit) leaves it unset. */
export type SaveProposalDraftResult = { ok: true; data: { proposalId: string; updatedAt: string } } | { ok: false; error: string; unconfirmed?: boolean }

export type SaveProposalDraftInput = {
  detachmentId: string
  proposalId: string | null
  expectedUpdatedAt: string | null
  items: ProposalItem[]
}

// An error carrying a SQLSTATE means the database answered and rolled back; only a transport failure (no SQLSTATE) or a missing result may have committed.
const isAnswered = (error: { code?: unknown }) => typeof error.code === 'string' && /^[0-9A-Z]{5}$/.test(error.code)

/** A write's refusal. `unconfirmed`: its answer was lost, so it may have committed. */
type WriteResult<T> = { ok: true; data: T } | { ok: false; error: string; unconfirmed?: boolean }

/**
 * Creates the draft row if `proposalId` is null and no open proposal already
 * exists for the detachment (rejects a stale editor instead of overwriting
 * the existing draft); otherwise replaces ALL items
 * atomically on the given draft. The RPC locks the parent and checks its
 * `updated_at` before replacing items; all changes roll back on failure.
 */
export async function saveProposalDraft(input: SaveProposalDraftInput): Promise<SaveProposalDraftResult> {
  try {
    const access = await requireSupervisorOrAdmin()
    if (!(await hasSupervisorCoverage(input.detachmentId, todayPHT()))) {
      return { ok: false, error: 'You are not assigned to this detachment.' }
    }

    // Per-user cap on the editor's autosave — the cheapest point that still
    // has an identity, before any DB work. Sized in lib/rate-limit/limits.ts
    // well above any real editing sitting (mirrors dar_draft_save).
    const limit = await gate('post_proposal_save', `user:${access.userId}`, {
      userId: access.userId,
      resourceType: 'detachment_post_proposals',
      resourceId: input.proposalId ?? input.detachmentId,
    })
    if (!limit.allowed) return { ok: false, error: rateLimitError(limit, 'post_proposal_save').message }

    const supabase = await createClient()
    // The database locks the parent and replaces items in ONE transaction.
    // A failed insert rolls back both deletion and version; never split this
    // into client-side claim/delete/insert requests.
    const items = input.items.map((item, index) => ({
      op: item.op, post_id: item.post_id, expected_updated_at: item.expected_updated_at,
      sort_order: item.sort_order ?? index, post_code: item.post_code, post_name: item.post_name,
      shift_filter: item.shift_filter, command_role: item.command_role, days_active: item.days_active,
      post_type: item.post_type, area_id: item.area_id, area_name: item.area_name,
      ds_start: item.ds_start, ds_end: item.ds_end, ns_start: item.ns_start, ns_end: item.ns_end, note: item.note,
    }))
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data, error } = await (supabase as any).rpc('save_post_proposal_draft', {
      p_detachment_id: input.detachmentId, p_proposal_id: input.proposalId,
      p_expected_updated_at: input.expectedUpdatedAt, p_items: items,
    }).single()
    if (error?.code === 'EWT01') return { ok: false, error: 'This proposal was changed since you loaded it. Reload and try again.' }
    if (error || !data) return { ok: false, ...(error && isAnswered(error) ? {} : { unconfirmed: true }), error: 'Could not confirm the save. Reload to check the latest draft before trying again.' }
    const proposalId = data.proposal_id as string

    void logAuditEvent({
      action: AUDIT_ACTIONS.post_proposal.draft_saved,
      resourceType: 'detachment_post_proposals',
      resourceId: proposalId as string,
      metadata: { detachment_id: input.detachmentId, item_count: input.items.length },
    }).catch(() => {})

    revalidatePath(SUPERVISOR_DAILY_REPORTS_PATH)
    return { ok: true, data: { proposalId: proposalId as string, updatedAt: data.updated_at as string } }
  } catch (err) {
    if (isNextRedirect(err)) throw err
    console.error('[saveProposalDraft] unexpected error', err)
    return { ok: false, unconfirmed: true, error: 'Could not save this proposal. Please try again.' }
  }
}

type SubmittableProposal = { id: string; detachment_id: string; status: string; updated_at: string; items: Parameters<typeof mapProposalItemRows>[0] }

// The helpers below are shared by the single steps and applyProposalChanges. None is exported: an export from this file is a public
// endpoint, and they check nobody. None revalidates either: the calling action does, once.

async function readForSubmit(
  supabase: Awaited<ReturnType<typeof createClient>>,
  proposalId: string,
): Promise<Result<SubmittableProposal>> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: proposal, error } = await (supabase as any)
    .from('detachment_post_proposals')
    .select('id, detachment_id, status, updated_at, items:detachment_post_proposal_items(*)')
    .eq('id', proposalId)
    .maybeSingle()
  if (error || !proposal) return { ok: false, error: 'Proposal not found.' }
  if (!proposal.detachment_id) return { ok: false, error: 'Templates cannot be submitted.' }
  return { ok: true, data: proposal as SubmittableProposal }
}

async function submitDraft(
  supabase: Awaited<ReturnType<typeof createClient>>,
  proposal: SubmittableProposal,
  { notify }: { notify: boolean },
): Promise<WriteResult<{ updatedAt: string }>> {
  if (proposal.status !== 'draft') {
    return { ok: false, error: `This proposal is already ${proposal.status}.` }
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: liveRows, error: liveErr } = await (supabase as any)
    .from('detachment_posts')
    .select(LIVE_POST_COLUMNS)
    .eq('detachment_id', proposal.detachment_id)
  if (liveErr) return { ok: false, error: 'Could not validate this proposal against the live posts. Please try again.' }

  const items = mapProposalItemRows(proposal.items)
  if (!items.length) return { ok: false, error: 'Nothing to send yet. Add or change at least one post first.' }
  const issues = validateProposal((liveRows ?? []) as LivePost[], items)
  if (issues.length) {
    const extra = issues.length > 1 ? ` (+${issues.length - 1} more issue${issues.length > 2 ? 's' : ''})` : ''
    return { ok: false, error: `${issues[0].message}${extra}` }
  }

  // (R6-B2) only the draft that was validated, at the site it was validated against: a merge that closed and moved it in between must not be turned back into 'submitted'
  // (R7-B1) and at the version it was validated at: a draft save (items replaced, updated_at advanced in one transaction) landing in between would be filed unvalidated
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: submitted, error: updErr } = await (supabase as any)
    .from('detachment_post_proposals')
    .update({ status: 'submitted' })
    .eq('id', proposal.id)
    .eq('status', 'draft')
    .eq('detachment_id', proposal.detachment_id)
    .eq('updated_at', proposal.updated_at)
    .select('id, updated_at')
  if (updErr) return { ok: false, ...(isAnswered(updErr) ? {} : { unconfirmed: true }), error: 'Could not submit this proposal. Please try again.' }
  if (!submitted?.length) return { ok: false, error: 'This proposal changed while you were submitting it. Reload and try again.' }

  void logAuditEvent({
    action: AUDIT_ACTIONS.post_proposal.submitted,
    resourceType: 'detachment_post_proposals',
    resourceId: proposal.id,
    metadata: { detachment_id: proposal.detachment_id, item_count: items.length },
  }).catch(() => {})

  if (notify) await emitProposalFiled(proposal.id)

  return { ok: true, data: { updatedAt: submitted[0].updated_at as string } }
}

/** Moves a draft to submitted after re-running validateProposal against
 *  fresh live posts (not the possibly-stale ones the editor loaded with). */
export async function submitProposal(proposalId: string): Promise<Result> {
  try {
    const supabase = await createClient()
    const read = await readForSubmit(supabase, proposalId)
    if (!read.ok) return read
    const proposal = read.data

    await requireSupervisorOrAdmin()
    if (!(await hasSupervisorCoverage(proposal.detachment_id, todayPHT()))) {
      return { ok: false, error: 'You are not assigned to this detachment.' }
    }

    const res = await submitDraft(supabase, proposal, { notify: true })
    if (!res.ok) return res

    revalidatePath(POSTS_PATH(proposal.detachment_id))
    revalidatePath(QUEUE_PATH)
    revalidatePath(SUPERVISOR_DAILY_REPORTS_PATH)

    return { ok: true, data: undefined }
  } catch (err) {
    if (isNextRedirect(err)) throw err
    console.error('[submitProposal] unexpected error', err)
    return { ok: false, error: 'Could not submit this proposal. Please try again.' }
  }
}

/** Moves a submitted-but-unreviewed proposal back to draft. The pin trigger
 *  refuses this once `reviewed_at` is set, so a race with an admin decision
 *  surfaces as a normal write error rather than corrupting state. */
export async function withdrawProposal(proposalId: string): Promise<Result> {
  try {
    const supabase = await createClient()
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data: proposal, error } = await (supabase as any)
      .from('detachment_post_proposals')
      .select('id, detachment_id, status')
      .eq('id', proposalId)
      .maybeSingle()
    if (error || !proposal) return { ok: false, error: 'Proposal not found.' }
    if (!proposal.detachment_id) return { ok: false, error: 'Templates cannot be withdrawn.' }

    await requireSupervisorOrAdmin()
    if (!(await hasSupervisorCoverage(proposal.detachment_id, todayPHT()))) {
      return { ok: false, error: 'You are not assigned to this detachment.' }
    }

    if (proposal.status !== 'submitted') {
      return { ok: false, error: `This proposal is ${proposal.status}, not submitted.` }
    }

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    // (R8-B2) only the submitted proposal that was read, at the site it was read at: an admin decision plus a merge landing in between (rejected, moved to the kept site) must not be
    // turned back into a draft there
    const { data: withdrawn, error: updErr } = await (supabase as any)
      .from('detachment_post_proposals')
      .update({ status: 'draft' })
      .eq('id', proposalId)
      .eq('status', 'submitted')
      .eq('detachment_id', proposal.detachment_id)
      .select('id')
    if (updErr) return { ok: false, error: 'Could not withdraw this proposal — it may have already been reviewed.' }
    if (!withdrawn?.length) return { ok: false, error: 'This proposal changed while you were withdrawing it. Reload and try again.' }

    void logAuditEvent({
      action: AUDIT_ACTIONS.post_proposal.withdrawn,
      resourceType: 'detachment_post_proposals',
      resourceId: proposalId,
      metadata: { detachment_id: proposal.detachment_id },
    }).catch(() => {})

    revalidatePath(POSTS_PATH(proposal.detachment_id))
    revalidatePath(QUEUE_PATH)
    revalidatePath(SUPERVISOR_DAILY_REPORTS_PATH)

    return { ok: true, data: undefined }
  } catch (err) {
    if (isNextRedirect(err)) throw err
    console.error('[withdrawProposal] unexpected error', err)
    return { ok: false, error: 'Could not withdraw this proposal. Please try again.' }
  }
}

/**
 * Clones the latest rejected proposal's items into a brand-new draft for the
 * same detachment, so the filer resumes from what they had instead of
 * retyping. The items are refreshed against the site's live posts first
 * (new stamps, renamed codes, duplicate command roles removed, vanished posts
 * dropped) and the notes come back as `changes`. Refuses when an open proposal already exists (the one-open-per-detachment
 * rule) — the caller should be editing that one instead.
 */
export async function reopenFromRejected(detachmentId: string): Promise<Result<{ proposalId: string; changes: string[] }>> {
  try {
    const access = await requireSupervisorOrAdmin()
    if (!(await hasSupervisorCoverage(detachmentId, todayPHT()))) {
      return { ok: false, error: 'You are not assigned to this detachment.' }
    }

    const supabase = await createClient()

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data: openRow, error: openErr } = await (supabase as any)
      .from('detachment_post_proposals')
      .select('id, status')
      .eq('detachment_id', detachmentId)
      .in('status', ['draft', 'submitted'])
      .is('template_name', null)
      .maybeSingle()
    if (openErr) return { ok: false, error: 'Could not check for an open proposal. Please try again.' }
    if (openRow) {
      return {
        ok: false,
        error: openRow.status === 'draft'
          ? 'A draft proposal already exists for this detachment. Edit it instead.'
          : 'A proposal for this detachment is already submitted for review.',
      }
    }

    const rejected = await getLatestRejected(detachmentId)
    if (!rejected) return { ok: false, error: 'No rejected proposal found for this detachment.' }
    if (!rejected.items.length) {
      return { ok: false, error: 'The rejected request had no post changes, so there is nothing to start from. Build a new request instead.' }
    }

    // Read the live posts BEFORE inserting the draft, so a failed read leaves no empty draft behind.
    let refreshed: ReturnType<typeof refreshReopenedItems>
    try {
      refreshed = refreshReopenedItems(rejected.items, await readClonePosts(detachmentId))
    } catch {
      return { ok: false, error: 'Could not check the current posts for this detachment. Please try again.' }
    }
    if (!refreshed.items.length) {
      return { ok: false, error: 'The posts in the rejected request are no longer at this site, so there is nothing to start from. Build a new request instead.' }
    }

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data: created, error: insErr } = await (supabase as any)
      .from('detachment_post_proposals')
      .insert({ detachment_id: detachmentId, proposed_by: access.userId, status: 'draft' })
      .select('id')
      .single()
    if (insErr || !created) return { ok: false, error: 'Could not start a new proposal from the rejected one. Please try again.' }
    const proposalId = created.id as string

    const rows = refreshed.items.map((item, idx) => ({
      proposal_id: proposalId,
      op: item.op,
      post_id: item.post_id,
      expected_updated_at: item.expected_updated_at,
      sort_order: idx,
      post_code: item.post_code,
      post_name: item.post_name,
      shift_filter: item.shift_filter,
      command_role: item.command_role,
      days_active: item.days_active,
      post_type: item.post_type,
      area_id: item.area_id,
      area_name: item.area_name,
      ds_start: item.ds_start,
      ds_end: item.ds_end,
      ns_start: item.ns_start,
      ns_end: item.ns_end,
      note: item.note,
    }))
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { error: itemsErr } = await (supabase as any).from('detachment_post_proposal_items').insert(rows)
    if (itemsErr) {
      return { ok: false, error: 'Started the new draft, but could not copy its items. Reload and try again.' }
    }

    void logAuditEvent({
      action: AUDIT_ACTIONS.post_proposal.draft_saved,
      resourceType: 'detachment_post_proposals',
      resourceId: proposalId,
      metadata: { detachment_id: detachmentId, reopened_from: rejected.id },
    }).catch(() => {})

    revalidatePath(POSTS_PATH(detachmentId))
    revalidatePath(QUEUE_PATH)
    revalidatePath(SUPERVISOR_DAILY_REPORTS_PATH)

    return { ok: true, data: { proposalId, changes: refreshed.changes } }
  } catch (err) {
    if (isNextRedirect(err)) throw err
    console.error('[reopenFromRejected] unexpected error', err)
    return { ok: false, error: 'Could not start a new proposal from the rejected one. Please try again.' }
  }
}

// =======================================================================
// Admin-only four
// =======================================================================

/** Said when the request is no longer the revision the admin was shown; apply_post_proposal_checked says the same under its lock. */
const REQUEST_CHANGED_TEXT = 'This request was changed after you opened it, so nothing was approved. Reload the page to see the changes, then approve it again.'

/** `expectedUpdatedAt`: link only that revision. The link moves the version, so the new one comes back. */
async function linkIdof(proposalId: string, idofEntryId: string | null, expectedUpdatedAt?: string): Promise<WriteResult<{ detachmentId: string | null; updatedAt: string | null }>> {
  const supabase = await createClient()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: proposal, error } = await (supabase as any)
    .from('detachment_post_proposals')
    .select('id, detachment_id, status')
    .eq('id', proposalId)
    .maybeSingle()
  if (error || !proposal) return { ok: false, error: 'Proposal not found.' }
  if (proposal.status !== 'draft' && proposal.status !== 'submitted') {
    return { ok: false, error: 'This proposal has already been reviewed.' }
  }

  if (idofEntryId) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data: idof, error: idofErr } = await (supabase as any)
      .from('idof_entries')
      .select('id, detachment_id')
      .eq('id', idofEntryId)
      .maybeSingle()
    if (idofErr || !idof) return { ok: false, error: 'IDOF entry not found.' }
    if (idof.detachment_id !== proposal.detachment_id) {
      return { ok: false, error: 'This IDOF belongs to a different detachment.' }
    }
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let update = (supabase as any)
    .from('detachment_post_proposals')
    .update({ idof_entry_id: idofEntryId })
    .eq('id', proposalId)
  if (expectedUpdatedAt !== undefined) update = update.eq('updated_at', expectedUpdatedAt)
  const { data: linked, error: updErr } = await update.select('updated_at')
  if (updErr) return { ok: false, ...(isAnswered(updErr) ? {} : { unconfirmed: true }), error: 'Could not link this IDOF. Please try again.' }
  if (expectedUpdatedAt !== undefined && !linked?.length) return { ok: false, error: REQUEST_CHANGED_TEXT }

  void logAuditEvent({
    action: AUDIT_ACTIONS.post_proposal.idof_linked,
    resourceType: 'detachment_post_proposals',
    resourceId: proposalId,
    metadata: { idof_entry_id: idofEntryId },
  }).catch(() => {})

  return { ok: true, data: { detachmentId: (proposal.detachment_id as string | null) ?? null, updatedAt: (linked?.[0]?.updated_at as string | undefined) ?? null } }
}

/** Admin only. Verifies the IDOF belongs to the same detachment before
 *  linking it — this is provenance for the duty-hour-change gate, not a
 *  headcount edit. Pass null to unlink. With `expectedUpdatedAt` (the revision
 *  on screen) a request changed since then is left alone. */
export async function linkProposalIdof(proposalId: string, idofEntryId: string | null, expectedUpdatedAt?: string): Promise<Result<{ updatedAt: string | null }>> {
  try {
    const gateRes = await requireAdminSectionEdit('clients', 'link an IDOF to a post proposal')
    if (!gateRes.ok) return { ok: false, error: gateRes.error }

    const res = await linkIdof(proposalId, idofEntryId, expectedUpdatedAt)
    if (!res.ok) return res

    if (res.data.detachmentId) revalidatePath(POSTS_PATH(res.data.detachmentId))
    revalidatePath(QUEUE_PATH)

    return { ok: true, data: { updatedAt: res.data.updatedAt } }
  } catch (err) {
    if (isNextRedirect(err)) throw err
    console.error('[linkProposalIdof] unexpected error', err)
    return { ok: false, error: 'Could not link this IDOF. Please try again.' }
  }
}

/** Apply's own wording: there is no filer to ask. The saved change keeps the old post version, so reloading alone would be refused again. */
const APPLY_STALE_POST_TEXT = 'A post was changed by someone else since you started, so nothing was applied. Reload the page, then use Revert or Undo on the posts you changed, make those changes again and apply.'

/** `linkedSite` / `linkedVersion`: the approval was refused after the IDOF link had been written, so that site's pages still owe a
 *  revalidation and the request is now at this version. */
type ApproveOutcome =
  | { ok: true; data: { postIds: string[]; detachmentId: string | undefined } }
  | { ok: false; error: string; linkedSite?: string; linkedVersion?: string; unconfirmed?: boolean }

async function approveSubmitted(proposalId: string, { expectedUpdatedAt, reviewerId, enableDar, idofEntryId, notify, staleText }: {
  /** The revision the admin confirmed; nothing else is published. */
  expectedUpdatedAt: string
  reviewerId: string
  enableDar: boolean
  idofEntryId: string | null
  /** Said when a post changed meanwhile; the default speaks to a reviewer. */
  staleText?: string
  /** Given the login that started the draft: whether to tell the filer it was reviewed. */
  notify: (filedBy: string | null) => boolean
}): Promise<ApproveOutcome> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const admin = createAdminClient() as any

  const { data: proposalRow, error: rowErr } = await admin
    .from('detachment_post_proposals')
    .select('detachment_id, proposed_by, updated_at, items:detachment_post_proposal_items(*)')
    .eq('id', proposalId)
    .maybeSingle()
  if (rowErr || !proposalRow) return { ok: false, error: 'Could not read this proposal. Please try again.' }
  if (proposalRow.updated_at !== expectedUpdatedAt) return { ok: false, error: REQUEST_CHANGED_TEXT }
  const detachmentId = (proposalRow.detachment_id as string | undefined) ?? undefined
  const items = mapProposalItemRows(proposalRow.items)
  if (!items.length) {
    return { ok: false, error: 'This request has no post changes, so there is nothing to approve. Reject it with a note instead.' }
  }

  // Re-run the structural rules at the WRITE boundary, not only at submit:
  // a proposal submitted before a rule existed (e.g. "a temporary post must
  // carry explicit shift, days and hours") would otherwise sail through
  // bulk approval — which checks only evaluateGate — and apply_post_proposal
  // writes whatever the items say. Same check submitProposal runs, against
  // the live table as it is NOW.
  if (detachmentId) {
    const { data: liveRows, error: liveErr } = await admin
      .from('detachment_posts')
      .select(LIVE_POST_COLUMNS)
      .eq('detachment_id', detachmentId)
    if (liveErr) return { ok: false, error: 'Could not validate this proposal against the live posts. Please try again.' }
    const issues = validateProposal((liveRows ?? []) as LivePost[], items)
    if (issues.length) {
      const extra = issues.length > 1 ? ` (+${issues.length - 1} more issue${issues.length > 2 ? 's' : ''})` : ''
      return { ok: false, error: `Cannot approve: ${issues[0].message}${extra}` }
    }
    // DAR on with no post to file it against leaves nobody able to enter the site's hours.
    const { data: site, error: siteErr } = await admin.from('detachments').select('is_dar_enabled').eq('id', detachmentId).maybeSingle()
    if (siteErr) return { ok: false, error: 'Could not validate this proposal against the live posts. Please try again.' }
    const darOn = site?.is_dar_enabled === true
    if (leavesDarWithoutPosts({ live: (liveRows ?? []) as LivePost[], items, darOn, enableDar })) {
      return { ok: false, error: darOn ? DAR_ON_NO_POSTS_TEXT : ENABLE_DAR_NO_POSTS_TEXT }
    }
  }

  // Written after the checks above, so a request refused by them keeps the link it had.
  let linkedSite: string | undefined
  let linkedVersion: string | undefined
  if (idofEntryId) {
    const linked = await linkIdof(proposalId, idofEntryId, expectedUpdatedAt)
    if (!linked.ok) return linked
    linkedSite = linked.data.detachmentId ?? undefined
    linkedVersion = linked.data.updatedAt ?? undefined
  }

  // The database checks the version again under its row lock, so a withdraw and resend landing after the read above is refused too.
  const { data: postIds, error } = await admin.rpc('apply_post_proposal_checked', {
    p_proposal_id: proposalId,
    p_reviewer: reviewerId,
    p_enable_dar: enableDar,
    p_expected_updated_at: linkedVersion ?? expectedUpdatedAt,
  })
  if (error) return { ok: false, error: friendlyRpcError(error, staleText), linkedSite, linkedVersion }

  const ids = (postIds ?? []) as string[]
  for (const id of ids) {
    void logAuditEvent({
      action: AUDIT_ACTIONS.dar.pool_change,
      resourceType: 'detachment_posts',
      resourceId: id,
      metadata: { action: 'proposal_apply', proposal_id: proposalId },
    }).catch(() => {})
  }
  void logAuditEvent({
    action: AUDIT_ACTIONS.post_proposal.approved,
    resourceType: 'detachment_post_proposals',
    resourceId: proposalId,
    metadata: { post_ids: ids, enable_dar: enableDar },
  }).catch(() => {})

  if (notify((proposalRow.proposed_by as string | null | undefined) ?? null)) await emitProposalReviewed(proposalId, true)

  return { ok: true, data: { postIds: ids, detachmentId } }
}

function revalidateAppliedPages(detachmentId: string | undefined): void {
  if (detachmentId) revalidatePath(POSTS_PATH(detachmentId))
  revalidatePath(QUEUE_PATH)
  revalidatePath(DAR_DASHBOARD_PATH)
  revalidatePath(SUPERVISOR_DAILY_REPORTS_PATH)
}

/**
 * Admin only. Applies the proposal via the DEFINER RPC (service-role only —
 * see apply_post_proposal's own header comment), audits both the per-post
 * pool change and the workflow event, and revalidates every page that shows
 * this detachment's posts or the queue. `idofEntryId` links that IDOF as part
 * of the approval, with linkProposalIdof's checks. `expectedUpdatedAt` is the
 * revision on screen; a refusal after the IDOF link reports the version it left.
 */
export async function approveProposal(
  proposalId: string,
  opts: { enableDar: boolean; idofEntryId?: string | null; expectedUpdatedAt: string },
): Promise<{ ok: true; data: { postIds: string[] } } | { ok: false; error: string; updatedAt?: string }> {
  try {
    const gateRes = await requireAdminSectionEdit('clients', 'approve post proposals')
    if (!gateRes.ok) return { ok: false, error: gateRes.error }

    // A posted call may leave it out: without it there is nothing to hold the approval to.
    if (typeof opts?.expectedUpdatedAt !== 'string' || !opts.expectedUpdatedAt) return { ok: false, error: REQUEST_CHANGED_TEXT }

    const res = await approveSubmitted(proposalId, {
      expectedUpdatedAt: opts.expectedUpdatedAt,
      reviewerId: gateRes.access.userId,
      // A server action takes whatever is posted, and a dropped p_enable_dar falls back to the RPC's default of TRUE.
      enableDar: opts?.enableDar === true,
      idofEntryId: opts?.idofEntryId || null,
      notify: () => true,
    })
    if (!res.ok) {
      if (res.linkedSite) {
        revalidatePath(POSTS_PATH(res.linkedSite))
        revalidatePath(QUEUE_PATH)
      }
      return { ok: false, error: res.error, ...(res.linkedVersion ? { updatedAt: res.linkedVersion } : {}) }
    }

    revalidateAppliedPages(res.data.detachmentId)

    return { ok: true, data: { postIds: res.data.postIds } }
  } catch (err) {
    if (isNextRedirect(err)) throw err
    console.error('[approveProposal] unexpected error', err)
    return { ok: false, error: 'Could not approve this proposal. Please try again.' }
  }
}

// =======================================================================
// Admin Apply: save, send and approve in one call
// =======================================================================

export type ApplyProposalChangesInput = SaveProposalDraftInput & {
  /** IDOF to link with the approval; null leaves the draft's link as it is. */
  idofEntryId: string | null
  enableDar: boolean
}

/** A refusal after the draft was saved. `current` is the version the editor goes on with (null: reload first); `pending`: the draft
 *  could not be put back, so the changes are waiting for approval. */
export type ApplyRefusal = { ok: false; error: string; current: { proposalId: string; updatedAt: string } | null; pending: boolean }

export type ApplyProposalChangesResult =
  | { ok: true; data: { postIds: string[] } }
  | { ok: false; error: string; unconfirmed?: boolean }   // not allowed, or the save failed: saveProposalDraft's own answer
  | ApplyRefusal

/** Puts a draft whose approval was refused back the way the editor can go on with it. `sent`: the version of the submission this
 *  call made (null: none confirmed). Only that one is withdrawn; a submission at any other version is somebody else's, unless
 *  `unconfirmed` (an answer to our send or link was lost), when it may be our own. */
async function returnToDraft(
  detachmentId: string, saved: { proposalId: string; updatedAt: string }, sent: string | null, unconfirmed: boolean, refusal: string,
): Promise<ApplyRefusal> {
  const { proposalId } = saved
  const at = (updatedAt: string) => ({ proposalId, updatedAt })
  const refused = (current: ApplyRefusal['current'], error = refusal): ApplyRefusal => ({ ok: false, error, current, pending: false })
  const waiting = (current: ApplyRefusal['current']): ApplyRefusal => ({
    ok: false,
    error: `${refusal} Your changes are saved, but they are now waiting for approval. Approve or withdraw them in the panel above.`,
    current,
    pending: true,
  })
  try {
    const supabase = await createClient()
    let revertFailed = false
    if (sent) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const { data: reverted, error: revertErr } = await (supabase as any)
        .from('detachment_post_proposals')
        .update({ status: 'draft' })
        .eq('id', proposalId)
        .eq('status', 'submitted')
        .eq('detachment_id', detachmentId)
        .eq('updated_at', sent)
        .select('id, updated_at')
      if (reverted?.length) {
        void logAuditEvent({
          action: AUDIT_ACTIONS.post_proposal.withdrawn,
          resourceType: 'detachment_post_proposals',
          resourceId: proposalId,
          metadata: { detachment_id: detachmentId },
        }).catch(() => {})
        return refused(at(reverted[0].updated_at as string))
      }
      revertFailed = !!revertErr
    }

    // Nothing to put back (the send never happened), or the put-back did not: see what is there.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data: row, error: rowErr } = await (supabase as any)
      .from('detachment_post_proposals')
      .select('status, updated_at')
      .eq('id', proposalId)
      .maybeSingle()
    if (rowErr || !row) return revertFailed ? waiting(null) : refused(null)
    if (row.status === 'submitted') {
      if (row.updated_at === sent) return waiting(at(sent!))
      if (unconfirmed) {
        return { ok: false, current: null, pending: true,
          error: 'Nothing was applied. This request is waiting for approval, and because an answer was lost it may be your own: reload the page to check it before approving or withdrawing it.' }
      }
      return refused(null, 'Someone else changed this request and sent it for approval while you were applying it, so nothing was applied. Reload the page to see it.')
    }
    if (row.status === 'approved') return refused(null, 'This request has already been approved, so the posts are live. Reload to see them.')
    if (row.status === 'rejected') return refused(null, 'This request was rejected while it was being applied. Reload to see it.')
    // A draft at another version was written by somebody else: hand back nothing, so the editor reloads instead of saving over it.
    return refused(row.updated_at === saved.updatedAt ? at(saved.updatedAt) : null)
  } catch (err) {
    if (isNextRedirect(err)) throw err
    console.error('[applyProposalChanges] could not return the draft', { proposalId, error: err })
    return sent ? waiting(null) : refused(null)
  }
}

/**
 * Admin only. Saves the editor's changes and makes them live in one call: save draft, send, link the IDOF, approve — the same steps,
 * checks and audit events as doing them one by one. No "filed" notice; "reviewed" only when somebody else started the draft.
 * A refusal after the save puts the request back to draft.
 */
export async function applyProposalChanges(input: ApplyProposalChangesInput): Promise<ApplyProposalChangesResult> {
  const gateRes = await requireAdminSectionEdit('clients', 'apply post changes')
  if (!gateRes.ok) return { ok: false, error: gateRes.error }

  const { detachmentId, proposalId: existingId, expectedUpdatedAt, items } = input
  const saved = await saveProposalDraft({ detachmentId, proposalId: existingId, expectedUpdatedAt, items })
  if (!saved.ok) return saved
  const { proposalId } = saved.data

  let refusal: string
  // The version of our own submission, followed through the IDOF link; null while we have sent nothing.
  let ours: string | null = null
  // Our send, or the link after it, may have landed at a version we never learnt.
  let unconfirmed = false
  try {
    const supabase = await createClient()
    const read = await readForSubmit(supabase, proposalId)
    // From here a thrown error leaves the outcome unknown; a returned refusal says for itself.
    unconfirmed = true
    // Only the version just saved: a save by someone else in between would put changes live that this admin never saw. From 'submitted' on, items cannot be edited.
    const sent = !read.ok ? read
      : read.data.updated_at !== saved.data.updatedAt ? { ok: false as const, error: 'Someone else changed this draft while you were applying it. Reload the page to see their changes, then apply again.' }
        : await submitDraft(supabase, read.data, { notify: false })
    if (sent.ok) ours = sent.data.updatedAt
    const res: ApproveOutcome = sent.ok
      ? await approveSubmitted(proposalId, {
          expectedUpdatedAt: sent.data.updatedAt,
          reviewerId: gateRes.access.userId,
          enableDar: input.enableDar === true,
          idofEntryId: input.idofEntryId || null,
          notify: filedBy => filedBy !== gateRes.access.userId,
          staleText: APPLY_STALE_POST_TEXT,
        })
      : sent
    if (res.ok) {
      revalidateAppliedPages(detachmentId)
      return { ok: true, data: { postIds: res.data.postIds } }
    }
    refusal = res.error
    ours = res.linkedVersion ?? ours
    unconfirmed = !!res.unconfirmed
  } catch (err) {
    if (isNextRedirect(err)) throw err
    console.error('[applyProposalChanges] unexpected error', { proposalId, error: err })
    refusal = 'Could not apply these changes. Please try again.'
  }

  const left = await returnToDraft(detachmentId, saved.data, ours, unconfirmed, refusal)
  revalidatePath(POSTS_PATH(detachmentId))
  revalidatePath(QUEUE_PATH)
  return left
}

/** Admin only. A reject reason is required — the RPC also enforces this, but
 *  failing fast here avoids a round trip for the common case. */
export async function rejectProposal(proposalId: string, reason: string): Promise<Result> {
  try {
    const gateRes = await requireAdminSectionEdit('clients', 'reject post proposals')
    if (!gateRes.ok) return { ok: false, error: gateRes.error }

    const trimmed = reason?.trim()
    if (!trimmed) return { ok: false, error: 'A reason is required to reject a proposal.' }

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const admin = createAdminClient() as any
    const { data: proposalRow } = await admin
      .from('detachment_post_proposals')
      .select('detachment_id')
      .eq('id', proposalId)
      .maybeSingle()
    const detachmentId = (proposalRow?.detachment_id as string | undefined) ?? undefined

    const { error } = await admin.rpc('reject_post_proposal', {
      p_proposal_id: proposalId,
      p_reviewer: gateRes.access.userId,
      p_reason: trimmed,
    })
    if (error) return { ok: false, error: friendlyRpcError(error) }

    void logAuditEvent({
      action: AUDIT_ACTIONS.post_proposal.rejected,
      resourceType: 'detachment_post_proposals',
      resourceId: proposalId,
      metadata: { reason: trimmed },
    }).catch(() => {})

    await emitProposalReviewed(proposalId, false)

    if (detachmentId) revalidatePath(POSTS_PATH(detachmentId))
    revalidatePath(QUEUE_PATH)
    revalidatePath(SUPERVISOR_DAILY_REPORTS_PATH)

    return { ok: true, data: undefined }
  } catch (err) {
    if (isNextRedirect(err)) throw err
    console.error('[rejectProposal] unexpected error', err)
    return { ok: false, error: 'Could not reject this proposal. Please try again.' }
  }
}

/**
 * Admin only. Loops approveProposal sequentially (each call is its own RPC
 * transaction) and SKIPS — rather than attempts and collects an error — any
 * proposal whose server-side evaluateGate(...).canApprove is false. The RPC
 * would refuse it anyway; skipping avoids burning an audit row (and, for a
 * blocking cell, a misleading "failed" row) on a proposal that was never
 * approvable in the first place.
 *
 * It never turns DAR on: the queue cannot show what that does to payroll hours.
 * Each request carries the version the queue showed, and only that one is approved.
 */
export async function bulkApproveProposals(
  requests: { id: string; expectedUpdatedAt: string }[],
): Promise<Result<{ results: { id: string; ok: boolean; error?: string }[] }>> {
  try {
    const gateRes = await requireAdminSectionEdit('clients', 'bulk approve post proposals')
    if (!gateRes.ok) return { ok: false, error: gateRes.error }

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const admin = createAdminClient() as any
    const results: { id: string; ok: boolean; error?: string }[] = []
    const todayStr = todayPHT()

    for (const { id, expectedUpdatedAt } of requests) {
      const { data: proposal, error } = await admin
        .from('detachment_post_proposals')
        .select('id, detachment_id, status, idof_entry_id, items:detachment_post_proposal_items(*)')
        .eq('id', id)
        .maybeSingle()
      if (error || !proposal) {
        results.push({ id, ok: false, error: 'Proposal not found.' })
        continue
      }
      if (proposal.status !== 'submitted') {
        results.push({ id, ok: false, error: `Skipped — proposal is ${proposal.status}, not submitted.` })
        continue
      }
      if (!proposal.detachment_id) {
        results.push({ id, ok: false, error: 'Skipped — this is a template, not a detachment proposal.' })
        continue
      }

      const items = mapProposalItemRows(proposal.items)
      if (!items.length) {
        results.push({ id, ok: false, error: 'Skipped — this request has no post changes. Reject it with a note instead.' })
        continue
      }

      const [{ data: liveRows, error: liveErr }, { data: idofRows }, { data: site, error: siteErr }] = await Promise.all([
        admin.from('detachment_posts').select(LIVE_POST_COLUMNS).eq('detachment_id', proposal.detachment_id),
        admin.from('idof_entries').select('*').eq('detachment_id', proposal.detachment_id),
        admin.from('detachments').select('is_dar_enabled').eq('id', proposal.detachment_id).maybeSingle(),
      ])
      if (liveErr || siteErr) {
        results.push({ id, ok: false, error: 'Skipped — could not validate this proposal against the live posts. Please try again.' })
        continue
      }
      const darOn = site?.is_dar_enabled === true
      if (leavesDarWithoutPosts({ live: (liveRows ?? []) as LivePost[], items, darOn, enableDar: false })) {
        results.push({ id, ok: false, error: `Skipped — ${DAR_ON_NO_POSTS_TEXT}` })
        continue
      }

      const verdict = evaluateGate({
        live: (liveRows ?? []) as LivePost[],
        items,
        idofs: (idofRows ?? []) as IdofEntry[],
        todayStr,
        idofLinked: !!proposal.idof_entry_id,
      })
      if (!verdict.canApprove) {
        const reason = verdict.blocking.length
          ? describeCell(verdict.blocking[0])
          : 'duty-hour changes need an IDOF linked before approval.'
        results.push({ id, ok: false, error: `Skipped — ${reason}` })
        continue
      }

      const res = await approveProposal(id, { enableDar: false, expectedUpdatedAt })
      results.push(res.ok ? { id, ok: true } : { id, ok: false, error: res.error })
    }

    return { ok: true, data: { results } }
  } catch (err) {
    if (isNextRedirect(err)) throw err
    console.error('[bulkApproveProposals] unexpected error', err)
    return { ok: false, error: 'Could not bulk-approve these proposals. Please try again.' }
  }
}

export async function getCloneOptions(targetDet: string) {
  const access = await requireSupervisorOrAdmin()
  if (!(await hasSupervisorCoverage(targetDet, todayPHT()))) throw new Error('You are not assigned to this detachment.')
  const [detachments, templates] = await Promise.all([listClonableDetachments(access), listTemplates()])
  return { detachments: detachments.filter(row => row.id !== targetDet), templates, templateScope: access.isAdmin ? 'organization' as const : 'site' as const }
}

export async function previewProposalClone(targetDet: string, source: CloneSource, version: CloneTargetVersion): Promise<Result<{ added: ProposalItem[]; changes: string[] }>> {
  try {
    const access = await requireSupervisorOrAdmin()
    if (!(await hasSupervisorCoverage(targetDet, todayPHT()))) return { ok: false, error: 'You are not assigned to this detachment.' }
    const { added, changes } = await prepareClone(targetDet, source, version, access)
    return { ok: true, data: { added, changes } }
  } catch (error) {
    if (isNextRedirect(error)) throw error
    // raw-db-error-ok: CloneError carries user-facing text
    return { ok: false, error: error instanceof CloneError ? error.message : 'Could not preview these posts.' }
  }
}

export async function cloneIntoDraft(targetDet: string, sourceDet: string, version: CloneTargetVersion): Promise<Result<{ proposalId: string; updatedAt: string; items: ProposalItem[] }>> {
  try {
    const access = await requireSupervisorOrAdmin()
    if (!(await hasSupervisorCoverage(targetDet, todayPHT()))) return { ok: false, error: 'You are not assigned to this detachment.' }
    const limit = await gate('post_proposal_save', `user:${access.userId}`, { userId: access.userId })
    if (!limit.allowed) return { ok: false, error: rateLimitError(limit, 'post_proposal_save').message }
    const { items } = await prepareClone(targetDet, { kind: 'detachment', id: sourceDet }, version, access)
    const saved = await saveProposalDraft({ detachmentId: targetDet, ...version, items })
    return saved.ok ? { ok: true, data: { ...saved.data, items } } : saved
  } catch (error) {
    if (isNextRedirect(error)) throw error
    // raw-db-error-ok: CloneError carries user-facing text
    return { ok: false, error: error instanceof CloneError ? error.message : 'Could not clone these posts.' }
  }
}

export async function applyTemplate(targetDet: string, templateId: string, version: CloneTargetVersion): Promise<Result<{ proposalId: string; updatedAt: string; items: ProposalItem[] }>> {
  try {
    const access = await requireSupervisorOrAdmin()
    if (!(await hasSupervisorCoverage(targetDet, todayPHT()))) return { ok: false, error: 'You are not assigned to this detachment.' }
    const limit = await gate('post_proposal_save', `user:${access.userId}`, { userId: access.userId })
    if (!limit.allowed) return { ok: false, error: rateLimitError(limit, 'post_proposal_save').message }
    const { items } = await prepareClone(targetDet, { kind: 'template', id: templateId }, version, access)
    const saved = await saveProposalDraft({ detachmentId: targetDet, ...version, items })
    return saved.ok ? { ok: true, data: { ...saved.data, items } } : saved
  } catch (error) {
    if (isNextRedirect(error)) throw error
    // raw-db-error-ok: CloneError carries user-facing text
    return { ok: false, error: error instanceof CloneError ? error.message : 'Could not apply this template.' }
  }
}

export async function saveAsTemplate(proposalId: string, name: string, expectedUpdatedAt: string): Promise<Result<{ templateId: string }>> {
  try {
    const access = await requireSupervisorOrAdmin()
    const limit = await gate('post_proposal_save', `user:${access.userId}`, { userId: access.userId })
    if (!limit.allowed) return { ok: false, error: rateLimitError(limit, 'post_proposal_save').message }
    const trimmed = name.trim()
    if (!trimmed || trimmed.length > 100) return { ok: false, error: 'Enter a template name of 1–100 characters.' }
    const proposal = await getProposal(proposalId)
    if (!proposal?.detachment_id || proposal.template_name) return { ok: false, error: 'Proposal not found.' }
    if (!(await hasSupervisorCoverage(proposal.detachment_id, todayPHT()))) return { ok: false, error: 'You are not assigned to this detachment.' }
    if (proposal.updated_at !== expectedUpdatedAt) return { ok: false, error: 'This proposal changed. Reload before saving a template.' }
    const live = await readClonePosts(proposal.detachment_id)
    // A reactivated post goes into the template as one more post to create, with the fields the request gives it.
    const fromPost = proposal.items.filter(item => item.op === 'update' || item.op === 'reactivate')
    if (fromPost.some(item => live.find(post => post.id === item.post_id)?.updated_at !== item.expected_updated_at)) {
      return { ok: false, error: 'A source post changed. Refresh this proposal before saving a template.' }
    }
    const source = await resolveCloneAreas(applyItemsToPosts(live, proposal.items).filter(post => post.is_active && post.fromItem))
    if (fromPost.some(item => !source.some(post => post.fromItem?.clientKey === item.clientKey))) {
      return { ok: false, error: 'A source post is no longer active. Refresh this proposal first.' }
    }
    const items = cloneItems(source, { existingCodes: [], hasDc: false, hasAdc: false })
    if (!items.length) return { ok: false, error: 'There are no posts to save as a template.' }
    const supabase = await createClient()
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data, error } = await (supabase as any).from('detachment_post_proposals').insert({
      detachment_id: access.isAdmin ? null : proposal.detachment_id, template_name: trimmed,
      proposed_by: access.userId, status: 'draft',
    }).select('id').single()
    if (error || !data) return { ok: false, error: error?.code === '23505' ? 'A template with this name already exists in this scope.' : 'Could not save this template.' }
    const rows = items.map(({ clientKey: _key, id: _id, ...item }) => ({ ...item, proposal_id: data.id }))
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { error: itemError } = await (supabase as any).from('detachment_post_proposal_items').insert(rows)
    if (itemError) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const { error: cleanupError } = await (createAdminClient() as any).from('detachment_post_proposals').delete()
        .eq('id', data.id).eq('proposed_by', access.userId).eq('status', 'draft').eq('template_name', trimmed)
      if (cleanupError) console.error('[saveAsTemplate] cleanup failed', cleanupError)
      return { ok: false, error: 'Could not save the template items. Please try again.' }
    }
    void logAuditEvent({
      action: AUDIT_ACTIONS.post_proposal.draft_saved, resourceType: 'detachment_post_proposals', resourceId: data.id,
      metadata: { template_name: trimmed, source_proposal_id: proposalId, detachment_id: access.isAdmin ? null : proposal.detachment_id, item_count: items.length },
    }).catch(() => {})
    return { ok: true, data: { templateId: data.id } }
  } catch (error) {
    if (isNextRedirect(error)) throw error
    console.error('[saveAsTemplate]', error)
    return { ok: false, error: 'Could not save this template. Please try again.' }
  }
}
