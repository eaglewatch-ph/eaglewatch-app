// lib/post-proposals/read.ts
//
// Server-only readers for the post-proposals feature. Every query here goes
// through the RLS-scoped client (createClient()) — RLS on
// detachment_post_proposals / detachment_post_proposal_items does the
// scoping (admin sees everything; a supervisor sees proposals for
// detachments they are the primary or an actively-covering supervisor for,
// via is_inspection_supervisor — see 20260915100000_post_proposals.sql).
import 'server-only'
import { cache } from 'react'
import type { SupervisorPortalAccess } from '@/lib/auth'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { createClient } from '@/lib/supabase/server'
import { readFailed } from '@/lib/sa-payroll/read-failed'
import { createAdminClient } from '@/lib/supabase/admin'
import { notifyAdmins } from '@/lib/notifications/admin-notify'
import { notifySupervisors } from '@/lib/notifications/supervisor-notify'
import { describeDiff, summarizeDiff } from './diff'
import { selectAllInChunks } from '@/lib/supabase/chunked-in'
import { employeeNamesByLogin } from '@/lib/employees/login-employee-names'
import type { DetachmentArea, DetachmentDutyWindows } from '@/lib/detachment-areas/types'
import type { IdofEntry } from '@/types/master-lists'
import type { LivePost, Proposal, ProposalItem, ProposalStatus } from './types'

// ---------------------------------------------------------------------
// Column lists + row mappers — shared with actions.ts so every reader and
// writer agrees on the exact live-post shape (posts/page.tsx's own select
// list, per the plan).
// ---------------------------------------------------------------------

export const LIVE_POST_COLUMNS =
  'id, post_code, post_name, display_order, shift_filter, command_role, days_active, post_type, is_active, updated_at, area_id, ds_start, ds_end, ns_start, ns_end'

/** Same list plus the area's name — the editor shows area names, not ids. */
export const LIVE_POST_COLUMNS_WITH_AREA = `${LIVE_POST_COLUMNS}, area:inspection_quadrants!area_id(name)`

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function mapLivePostRow(row: any): LivePost {
  return {
    id: row.id, post_code: row.post_code, post_name: row.post_name, display_order: row.display_order,
    shift_filter: row.shift_filter, command_role: row.command_role, days_active: row.days_active ?? [],
    post_type: row.post_type, is_active: row.is_active, updated_at: row.updated_at,
    area_id: row.area_id, area_name: row.area?.name ?? null,
    ds_start: row.ds_start, ds_end: row.ds_end, ns_start: row.ns_start, ns_end: row.ns_end,
  }
}

export type SitePostsAndIdofs = {
  live: LivePost[]
  ledger: IdofEntry[]
  postsError: string | null
  idofError: string | null
}

/**
 * `fetchAllRows` pages past PostgREST's 1,000-row response cap but THROWS
 * the raw PostgREST error object on a failed page — this loader's contract
 * (see below) is to never throw, so every paged read here goes through this
 * wrapper to turn that throw back into a `{ rows, error }` pair.
 */
async function pagedTableRead<T>(build: () => unknown): Promise<{ rows: T[]; error: string | null }> {
  try {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const rows = await fetchAllRows<T>(build as any)
    return { rows, error: null }
  } catch (err) {
    const message = err instanceof Error ? err.message : ((err as { message?: string } | null)?.message ?? String(err))
    return { rows: [], error: message }
  }
}

/**
 * One read of a site's live posts + full IDOF ledger — the shared "posts vs
 * IDOF" input every reader in this feature needs (the Posts vs IDOF tab,
 * IdofMismatchWidget via loadIdofMatchState, the IDOF entry form's
 * before-save preview). Wrapped in React's `cache()` (precedent:
 * lib/admin-rbac/access.ts's `getAdminAccess()`) so multiple callers asking
 * for the SAME detachmentId within one request/render share a single pair
 * of queries instead of each re-reading detachment_posts/idof_entries on
 * its own — on the IDOF edit page, loadIdofMatchState (via
 * IdofMismatchWidget) and the form's own preview data loader both want this
 * for the same site in the same request.
 *
 * Both reads go through `fetchAllRows` — a site with 1,000+ posts or IDOF
 * lines (a single .select() would silently cap at PostgREST's 1,000-row
 * ceiling) must not lose rows off the end of either table.
 *
 * Returns raw rows + error MESSAGES rather than throwing — callers decide
 * their own failure behavior: loadIdofMatchState throws (an admin surface
 * that must not silently show "no posts"), the form's preview loader
 * degrades to an empty/failed preview (informational, never blocks Save).
 */
export const loadSitePostsAndIdofs = cache(async (detachmentId: string): Promise<SitePostsAndIdofs> => {
  const supabase = await createClient()
  const [posts, idof] = await Promise.all([
    pagedTableRead<unknown>(() =>
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (supabase as any).from('detachment_posts').select(LIVE_POST_COLUMNS).eq('detachment_id', detachmentId),
    ),
    pagedTableRead<IdofEntry>(() =>
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (supabase as any).from('idof_entries').select('*').eq('detachment_id', detachmentId),
    ),
  ])
  return {
    live: posts.rows.map(mapLivePostRow),
    ledger: idof.rows,
    postsError: posts.error,
    idofError: idof.error,
  }
})

/**
 * Maps a detachment_post_proposal_items row to the shared ProposalItem
 * shape. An item on an existing post takes the POST id as its clientKey: the
 * editor grid keys that post's row by it, and a different key would add a
 * second item for the same post. A new post's item has only its own id.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function mapProposalItemRow(row: any): ProposalItem {
  return {
    id: row.id, clientKey: row.post_id ?? row.id, op: row.op, post_id: row.post_id,
    expected_updated_at: row.expected_updated_at, sort_order: row.sort_order,
    post_code: row.post_code, post_name: row.post_name, shift_filter: row.shift_filter,
    command_role: row.command_role, days_active: row.days_active, post_type: row.post_type,
    area_id: row.area_id, area_name: row.area_name, ds_start: row.ds_start, ds_end: row.ds_end,
    ns_start: row.ns_start, ns_end: row.ns_end, note: row.note,
  }
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function mapProposalItemRows(rows: any[] | null | undefined): ProposalItem[] {
  return (rows ?? []).map(mapProposalItemRow).sort((a, b) => a.sort_order - b.sort_order)
}

/** Maps a detachment_post_proposals row (with its `items` embed) to the
 *  shared Proposal shape, items sorted by sort_order. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function mapProposalRow(row: any): Proposal {
  return {
    id: row.id, detachment_id: row.detachment_id, template_name: row.template_name,
    status: row.status, proposed_by: row.proposed_by, submitted_at: row.submitted_at,
    reviewed_by: row.reviewed_by, reviewed_at: row.reviewed_at, reject_reason: row.reject_reason,
    idof_entry_id: row.idof_entry_id, applied_at: row.applied_at, enable_dar: row.enable_dar,
    created_at: row.created_at, updated_at: row.updated_at,
    items: mapProposalItemRows(row.items),
  }
}

const PROPOSAL_WITH_ITEMS_SELECT = '*, items:detachment_post_proposal_items(*)'

// ---------------------------------------------------------------------
// Single-proposal readers
// ---------------------------------------------------------------------

/** `failed` tells a read that errored from one that found nothing: both have a null `proposal`. */
export type ProposalRead = { proposal: Proposal | null; failed: boolean }

/**
 * The single open (draft or submitted) proposal for a detachment, or null.
 * The DB enforces at most one via detachment_post_proposals_one_open_per_det.
 */
export async function getOpenProposal(detachmentId: string): Promise<Proposal | null> {
  return (await readOpenProposal(detachmentId)).proposal
}

/** getOpenProposal for the editor pages, which must not take a failed read for a decided request. */
export async function readOpenProposal(detachmentId: string): Promise<ProposalRead> {
  const supabase = await createClient()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data, error } = await (supabase as any)
    .from('detachment_post_proposals')
    .select(PROPOSAL_WITH_ITEMS_SELECT)
    .eq('detachment_id', detachmentId)
    .in('status', ['draft', 'submitted'])
    .is('template_name', null)
    .maybeSingle()
  return { proposal: error || !data ? null : mapProposalRow(data), failed: !!error }
}

/**
 * Light existence check for the open (draft or submitted) proposal on a
 * detachment — same filters as getOpenProposal but selects only `id`, for
 * callers (the IDOF mismatch banner) that just need to know whether one
 * exists, not the full item set.
 */
export async function getOpenProposalId(detachmentId: string): Promise<string | null> {
  const supabase = await createClient()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data, error } = await (supabase as any)
    .from('detachment_post_proposals')
    .select('id')
    .eq('detachment_id', detachmentId)
    .in('status', ['draft', 'submitted'])
    .is('template_name', null)
    .maybeSingle()
  // Unlike getOpenProposal (whose callers already degrade a broken read to
  // "no open proposal"), this is the light read match-state.ts's "errors are
  // surfaced, not swallowed" docstring promises for all three of its reads —
  // so a real query error throws here; only a genuinely missing row is null.
  if (error) throw new Error(`getOpenProposalId: could not read open proposal for ${detachmentId}: ${error.message}`)
  if (!data) return null
  return data.id as string
}

export async function getProposal(id: string): Promise<Proposal | null> {
  const supabase = await createClient()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data, error } = await (supabase as any)
    .from('detachment_post_proposals')
    .select(PROPOSAL_WITH_ITEMS_SELECT)
    .eq('id', id)
    .maybeSingle()
  if (error || !data) return null
  return mapProposalRow(data)
}

/**
 * Most recently reviewed rejected proposal for a detachment — the "start
 * from the rejected one" source for reopenFromRejected. Ordered by
 * reviewed_at desc (nulls last) then created_at desc as a tiebreak.
 */
export async function getLatestRejected(detachmentId: string): Promise<Proposal | null> {
  return (await readLatestRejected(detachmentId)).proposal
}

export async function readLatestRejected(detachmentId: string): Promise<ProposalRead> {
  const supabase = await createClient()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data, error } = await (supabase as any)
    .from('detachment_post_proposals')
    .select(PROPOSAL_WITH_ITEMS_SELECT)
    .eq('detachment_id', detachmentId)
    .eq('status', 'rejected')
    .is('template_name', null)
    .order('reviewed_at', { ascending: false, nullsFirst: false })
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle()
  return { proposal: error || !data ? null : mapProposalRow(data), failed: !!error }
}

// ---------------------------------------------------------------------
// listProposals — cross-site review queue
// ---------------------------------------------------------------------

export type ProposalListRow = {
  id: string
  detachmentId: string | null
  detachmentName: string | null
  clientName: string | null
  status: ProposalStatus
  proposedBy: string
  proposerName: string
  submittedAt: string | null
  reviewedAt: string | null
  createdAt: string
  updatedAt: string
  enableDar: boolean
  idofEntryId: string | null
  itemCount: number
}

/**
 * Cross-site queue listing (admin review queue). Joins detachment/client
 * name, resolves the proposer's display name (employees.user_id first,
 * profiles fallback — proposed_by is an auth user id and admins have no
 * employees row, per the table comment), and counts each proposal's items
 * via a second, grouped-in-TS query. Expected volume is a few hundred rows
 * at most, so no paging yet — but every `.in()` is still chunked, both
 * because the id lists here can cross the 100-id URL-truncation line and
 * because that is what `npm run lint:wide-scope` requires.
 */
export async function listProposals(status: ProposalStatus[]): Promise<ProposalListRow[]> {
  const supabase = await createClient()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data, error } = await (supabase as any)
    .from('detachment_post_proposals')
    .select(
      'id, detachment_id, status, proposed_by, submitted_at, reviewed_at, created_at, updated_at, enable_dar, idof_entry_id, detachments(name, clients(name))',
    )
    .in('status', status)
    .is('template_name', null)
    .order('submitted_at', { ascending: false, nullsFirst: false })
    .order('created_at', { ascending: false })
  // A failed read throws (like a failed chunk below) so the page can say so, never show an empty queue.
  if (error) throw new Error(`listProposals: ${error.message ?? 'read failed'}`)
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const rows = (data ?? []) as any[]
  if (rows.length === 0) return []

  const ids = rows.map((r) => r.id as string)
  const proposerIds = [...new Set(rows.map((r) => r.proposed_by as string))]

  const [itemRows, nameByUserId] = await Promise.all([
    selectAllInChunks<{ proposal_id: string }>(
      ids,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (chunk) => (supabase as any).from('detachment_post_proposal_items').select('proposal_id').in('proposal_id', chunk),
    ),
    // Alias-aware: a proposer signed in with a linked login still gets their employee name. A failed chunk throws
    // (selectAllInChunks) instead of silently dropping names.
    employeeNamesByLogin(supabase, proposerIds),
  ])

  const countByProposal = new Map<string, number>()
  for (const r of itemRows) countByProposal.set(r.proposal_id, (countByProposal.get(r.proposal_id) ?? 0) + 1)

  const missing = proposerIds.filter((id) => !nameByUserId.has(id))
  if (missing.length) {
    const profs = await selectAllInChunks<{ id: string; first_name: string | null; last_name: string | null; full_name: string | null }>(
      missing,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (chunk) => (supabase as any).from('profiles').select('id, first_name, last_name, full_name').in('id', chunk),
    )
    for (const p of profs) {
      const name = [p.first_name, p.last_name].filter(Boolean).join(' ').trim() || p.full_name || '(unnamed)'
      nameByUserId.set(p.id, name)
    }
  }

  return rows.map((r) => ({
    id: r.id as string,
    detachmentId: (r.detachment_id as string | null) ?? null,
    detachmentName: r.detachments?.name ?? null,
    clientName: r.detachments?.clients?.name ?? null,
    status: r.status as ProposalStatus,
    proposedBy: r.proposed_by as string,
    proposerName: nameByUserId.get(r.proposed_by) ?? '(unnamed)',
    submittedAt: (r.submitted_at as string | null) ?? null,
    reviewedAt: (r.reviewed_at as string | null) ?? null,
    createdAt: r.created_at as string,
    updatedAt: r.updated_at as string,
    enableDar: r.enable_dar as boolean,
    idofEntryId: (r.idof_entry_id as string | null) ?? null,
    itemCount: countByProposal.get(r.id) ?? 0,
  }))
}

/**
 * Head count for the sidebar/launchpad "N submitted" badge. Contract: never
 * break the page — swallow every error, thrown or returned, and answer `null`
 * (UNKNOWN, never 0: the badge shows "?" rather than "nothing waiting").
 */
export async function countSubmittedProposals(): Promise<number | null> {
  try {
    const supabase = await createClient()
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const res = await (supabase as any)
      .from('detachment_post_proposals')
      .select('id', { count: 'exact', head: true })
      .eq('status', 'submitted')
      .is('template_name', null)
    if (readFailed(res)) {
      console.error('[nav] submitted post proposals count failed', { code: res.error?.code, status: res.status })
      return null
    }
    return res.count ?? 0
  } catch (error) {
    console.error('[nav] submitted post proposals count threw', { error })
    return null
  }
}

// ---------------------------------------------------------------------
// loadEditorContext — everything ProposalEditor needs to mount
// ---------------------------------------------------------------------

export type EditorContext = {
  live: LivePost[]
  idofs: IdofEntry[]
  areas: DetachmentArea[]
  dutyWindows: DetachmentDutyWindows
  detachmentName: string
  darOn: boolean
}

/**
 * Loads the live post table (with area names resolved), the IDOF ledger, the
 * area list, and the detachment's default duty windows — the full context
 * ProposalEditor needs to seed and validate a proposal for one detachment.
 * Throws if the detachment does not exist (callers are pages that already
 * validated the id, or admin/supervisor actions that just read it).
 */
export async function loadEditorContext(detachmentId: string): Promise<EditorContext> {
  const supabase = await createClient()
  // Every one of these four reads has its .error checked below. supabase-js RESOLVES errors
  // rather than throwing, so destructuring `data` alone turns any failure into "this site has
  // no posts" — and the editor would then invite a supervisor to re-create a post table that
  // already exists. An empty result and a broken query must not look the same here.
  const [
    { data: detachment, error: detErr },
    { data: liveRows, error: liveErr },
    { data: idofRows, error: idofErr },
    { data: areaRows, error: areaErr },
  ] = await Promise.all([
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (supabase as any)
      .from('detachments')
      .select('name, duty_ds_start, duty_ds_end, duty_ns_start, duty_ns_end, is_dar_enabled')
      .eq('id', detachmentId)
      .maybeSingle(),
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (supabase as any)
      .from('detachment_posts')
      .select(LIVE_POST_COLUMNS_WITH_AREA)
      .eq('detachment_id', detachmentId)
      .order('display_order'),
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (supabase as any).from('idof_entries').select('*').eq('detachment_id', detachmentId),
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (supabase as any)
      .from('detachment_areas')
      .select('id, detachment_id, name, sort_order, color')
      .eq('detachment_id', detachmentId)
      .order('sort_order'),
  ])
  if (detErr || !detachment) throw new Error(`loadEditorContext: detachment ${detachmentId} not found`)
  // Fail loudly rather than degrading to an empty editor. A page that throws is recoverable;
  // a page that quietly shows zero posts for a staffed site invites a supervisor to duplicate
  // the whole post table, and the duplicate codes only surface as a validation error at submit.
  if (liveErr) throw new Error(`loadEditorContext: could not read posts for ${detachmentId}: ${liveErr.message}`)
  if (idofErr) throw new Error(`loadEditorContext: could not read IDOF entries for ${detachmentId}: ${idofErr.message}`)
  if (areaErr) throw new Error(`loadEditorContext: could not read areas for ${detachmentId}: ${areaErr.message}`)

  return {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    live: ((liveRows ?? []) as any[]).map(mapLivePostRow),
    idofs: (idofRows ?? []) as IdofEntry[],
    areas: (areaRows ?? []) as DetachmentArea[],
    dutyWindows: {
      duty_ds_start: detachment.duty_ds_start,
      duty_ds_end: detachment.duty_ds_end,
      duty_ns_start: detachment.duty_ns_start,
      duty_ns_end: detachment.duty_ns_end,
    },
    detachmentName: detachment.name,
    darOn: detachment.is_dar_enabled === true,
  }
}

// ---------------------------------------------------------------------------
// Notification emitters (PR2 Task 15).
//
// Both fan out through the registry rows seeded in 20260915100200
// (post_proposal_filed / post_proposal_reviewed), so the registry's `enabled`
// flag, channel list and audience are the switches — there is nothing to gate
// here. Each swallows its own errors: the status change these announce has
// already committed, so a failed fan-out must not present as a failed action.
//
// They live HERE rather than in actions.ts on purpose: this module is server-only
// but is NOT a 'use server' module, so these are plain functions. An export from
// actions.ts would be a directly-callable POST endpoint, and once PR2 gives these
// bodies a notification fan-out, an ungated one would let any signed-in user spray
// notifications at the deployment admins.
// ---------------------------------------------------------------------------

export async function emitProposalFiled(proposalId: string): Promise<void> {
  try {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const admin = createAdminClient() as any
    const { data: row } = await admin
      .from('detachment_post_proposals')
      .select(`${PROPOSAL_WITH_ITEMS_SELECT}, detachment:detachments!detachment_id(name)`)
      .eq('id', proposalId)
      .maybeSingle()
    // A template row (detachment_id NULL) is never submitted, so it never fires.
    if (!row?.detachment_id) return

    const proposal = mapProposalRow(row)
    const detachmentId = row.detachment_id as string
    const detName = (row.detachment?.name as string | null) ?? 'a detachment'

    // Service-role read: the diff must describe the same live table the RPC
    // will validate against, not the subset the filer can see.
    const { data: liveRows } = await admin
      .from('detachment_posts')
      .select(LIVE_POST_COLUMNS)
      .eq('detachment_id', detachmentId)
    const summary = summarizeDiff(((liveRows ?? []) as any[]).map(mapLivePostRow), proposal.items)

    await notifyAdmins({
      allFailed: 'queue',
      type: 'post_proposal_filed',
      priority: 'medium',
      detachmentId,
      resourceType: 'detachment_post_proposals',
      resourceId: proposalId,
      title: `Post table proposal · ${detName}`,
      body: describeDiff(summary),
      payload: {
        proposal_id: proposalId,
        detachment_id: detachmentId,
        detachment_name: detName,
        item_count: proposal.items.length,
        creates: summary.creates,
        hour_changes: summary.hourChanges,
        deactivations: summary.deactivations,
        cosmetic: summary.cosmetic,
        new_areas: summary.areasNew,
      },
    }, { detachmentId })
  } catch (err) {
    // Never fail the submit because the fan-out failed — the proposal is
    // already 'submitted' and visible in the queue by the time we get here.
    console.error('[emitProposalFiled] fan-out failed', { proposalId, error: err })
  }
}

export async function emitProposalReviewed(proposalId: string, approved: boolean): Promise<void> {
  try {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const admin = createAdminClient() as any
    const { data: row } = await admin
      .from('detachment_post_proposals')
      .select('id, detachment_id, proposed_by, reject_reason, enable_dar, detachment:detachments!detachment_id(name)')
      .eq('id', proposalId)
      .maybeSingle()
    if (!row?.detachment_id) return

    const detachmentId = row.detachment_id as string
    const detName = (row.detachment?.name as string | null) ?? 'a detachment'
    const reason = (row.reject_reason as string | null)?.trim() || null

    // The registry audience for this kind is [{"t":"filer"}] — without
    // filerUserId resolveAudience yields nobody and the message is dropped.
    await notifySupervisors({
      allFailed: 'queue',
      type: 'post_proposal_reviewed',
      priority: 'medium',
      detachmentId,
      filerUserId: (row.proposed_by as string | null) ?? null,
      title: approved ? `Post table approved · ${detName}` : `Post table rejected · ${detName}`,
      body: approved
        ? 'It is now the live DAR roster.'
        : (reason ? `Reason: ${reason}` : 'No reason was recorded. Ask the reviewing admin before re-filing.'),
      payload: {
        proposal_id: proposalId,
        detachment_id: detachmentId,
        approved,
        reject_reason: reason,
      },
    })
  } catch (err) {
    // The approve already committed inside the RPC; a failed fan-out must not
    // surface as a failed approval.
    console.error('[emitProposalReviewed] fan-out failed', { proposalId, error: err })
  }
}


/** RLS-scoped options intersected with the supervisor's access snapshot. */
export async function listClonableDetachments(access: SupervisorPortalAccess): Promise<{ id: string; name: string }[]> {
  if (!access.isAdmin && !access.detachmentIds.length) return []
  const supabase = await createClient()
  const rows = await fetchAllRows<{ id: string; name: string }>(() =>
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (supabase as any).from('detachments').select('id, name, detachment_posts!inner(id)')
      .eq('detachment_posts.is_active', true).order('name'),
  )
  const allowed = new Set(access.detachmentIds)
  return rows.filter(row => access.isAdmin || allowed.has(row.id)).map(({ id, name }) => ({ id, name }))
}

export async function listTemplates(): Promise<{ id: string; name: string; detachmentId: string | null }[]> {
  const supabase = await createClient()
  const rows = await fetchAllRows<{ id: string; template_name: string; detachment_id: string | null }>(() =>
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (supabase as any).from('detachment_post_proposals').select('id, template_name, detachment_id')
      .not('template_name', 'is', null).eq('status', 'draft').order('template_name'),
  )
  return rows.map(row => ({ id: row.id, name: row.template_name, detachmentId: row.detachment_id }))
}
