/* eslint-disable @typescript-eslint/no-explicit-any */
// lib/guard-requests/records-query.ts
//
// Server-only paginated reader over v_guard_request_queue for the
// supervisors-portal Movements & Requests tab (Task 9) — the requests
// sibling of lib/movements/records-query.ts. Unlike the admin queue page
// (app/dashboard/admin/deployment/guard-request/page.tsx), which paginates
// four per-status sections independently, this reader runs ONE query with a
// combined status filter. Never import this from a client component — it
// pulls in lib/supabase/server.
//
// The row mapping + submitter fan-out REPLICATE the admin queue page's
// (deliberately — the task forbids refactoring the admin page here). The
// two-step auth-id → display-name resolution is shared via
// lib/movements/resolve-user-names.ts (same logic the admin page inlines);
// the admin-badge set lookup is duplicated below. Flag for a future
// consolidation pass.

import { createClient } from '@/lib/supabase/server'
import { selectInChunks } from '@/lib/supabase/chunked-in'
import { tokenizeEmployeeSearch } from '@/lib/employee-search-tokens'
import { resolveUserNames } from '@/lib/movements/resolve-user-names'
import { applyRequestSort } from './sort'
import { getCoguardVoteSummaries, type CoguardVoteCounts } from './queries'
import type { RequestRecordsParams } from './records-params'
import type { GuardRequestRow } from './types'
import { approvalSnapshotOf } from './approval-snapshot'
import type { GuardRequestQueueRow } from '@/app/dashboard/admin/deployment/guard-request/guard-request-config'
import { ADMIN_TIER_ROLES } from '@/lib/roles'

// The admin queue's select, plus the portal-only fields: filing_supervisor_id
// (owner check for the supervisor row actions — isOwner = filing_supervisor_id
// === currentUserId) and the revise-payload fields the Task-6 supervisor
// Revise/Edit modal pre-fills from (all verified present on the view, which
// is guard_requests.* + flattened guard/detachment display names).
const COLS = `id, request_type, status, subject_guard_id, filing_supervisor_id, detachment_id,
  start_date, end_date, filed_at, created_at, reason, admin_note,
  request_letter_url, proof_ticket_url,
  date_submitted, location_during_leave, unused_recruit_benefit,
  supervisor_recommendation, supervisor_reason, supervisor_remarks,
  guard_full_name, guard_code, guard_position, guard_photo_url, detachment_name`

/** GuardRequestQueueRow (the admin queue's flattened row — canonical type,
 *  not redefined here) widened with the portal-only fields above. Still
 *  assignable to GuardRequestQueueRow[] for shared components. Nullability
 *  of the picked revise fields follows GuardRequestRow
 *  (lib/guard-requests/types.ts). */
export type RequestRecordsRow = GuardRequestQueueRow & {
  /** auth.users id of the filing supervisor. The DB column is NOT NULL —
   *  the defensive null just mirrors the admin page's mapping pattern. */
  filing_supervisor_id: string | null
} & Pick<
    GuardRequestRow,
    | 'date_submitted'
    | 'location_during_leave'
    | 'unused_recruit_benefit'
    | 'supervisor_recommendation'
    | 'supervisor_reason'
    | 'supervisor_remarks'
  >

export type RequestRecordsResult = {
  rows: RequestRecordsRow[]
  total: number
  /** Effective page (may differ from params.page when reqId forced a jump). */
  page: number
  voteCounts: Record<string, CoguardVoteCounts>
}

export async function loadRequestRecords(opts: {
  params: RequestRecordsParams
  /** Detachment allowlist. Callers guarantee a bounded list (an officer's
   *  portfolio) — never the full company. */
  scopeIds: string[]
  /** ?req= deep-link: force the page containing this row (default sort only). */
  reqId?: string | null
  /** True when the URL carried an explicit `${prefix}page` (disables the jump). */
  explicitPage?: boolean
}): Promise<RequestRecordsResult> {
  const { params, scopeIds } = opts
  if (scopeIds.length === 0) return { rows: [], total: 0, page: params.page, voteCounts: {} }
  const supabase = await createClient()

  // Tokens from tokenizeEmployeeSearch are %/_-escaped and comma/paren-free,
  // so they're safe to embed in PostgREST .or() syntax.
  const searchTokens = params.q ? tokenizeEmployeeSearch(params.q) : []

  // ── shared filtered-query builder ─────────────────────────────────────
  // ONE builder feeds both the page query and the ?req= jump head-count so
  // the two can never drift apart (a drifted count would compute the wrong
  // page and the highlighter would miss its row).
  const buildFiltered = (select: string, head = false) => {
    let q = (supabase as any)
      .from('v_guard_request_queue')
      .select(select, { count: 'exact', ...(head ? { head: true } : {}) })
      // wide-scope-ok: scopeIds is the supervisor-portal allowlist, max 26 detachments
      .in('detachment_id', scopeIds)
    if (params.type) q = q.eq('request_type', params.type)
    if (params.status) q = q.eq('status', params.status)
    if (params.startDate) q = q.gte('start_date', params.startDate)
    if (params.endDate) q = q.lte('start_date', params.endDate)
    // Each token must match guard_code OR guard_full_name on the row;
    // multiple .or() calls AND together. Repeating per-token is what enables
    // "Zufono Digu" → "Digu, Zufono C." matching. Mirrors the admin queue
    // page's search on the same view columns.
    for (const t of searchTokens) {
      q = q.or(`guard_code.ilike.%${t}%,guard_full_name.ilike.%${t}%`)
    }
    return q
  }

  // ── ?req= page jump ───────────────────────────────────────────────────
  // Notification deep-links land with ?req=<id> but no page — a server-
  // paginated table must force itself to the page CONTAINING that row or
  // the highlighter can't find it. Only under the default sort (created_at
  // desc): under a column sort the row's rank isn't derivable from one
  // timestamp comparison. An explicit `${prefix}page` in the URL means the
  // user has navigated since landing — respect their page instead.
  let page = params.page
  if (opts.reqId && !opts.explicitPage && params.sort == null) {
    const { data: target } = await (supabase as any)
      .from('guard_requests')
      .select('id, created_at')
      .eq('id', opts.reqId)
      // wide-scope-ok: scopeIds is the supervisor-portal allowlist, max 26 detachments
      .in('detachment_id', scopeIds)
      .maybeSingle()
    if (target?.created_at) {
      // Rows ahead of the target under created_at desc = same filters,
      // strictly-newer created_at. head:true → count only, no row payload.
      const { count: aheadCount } = await buildFiltered('id', true).gt(
        'created_at',
        target.created_at,
      )
      page = Math.floor((aheadCount ?? 0) / params.pageSize) + 1
    }
    // Not found in scope (cancelled elsewhere / tampered id) → keep params.page.
  }

  // ── page query ────────────────────────────────────────────────────────
  let query = buildFiltered(COLS)
  if (params.sort) {
    // applyRequestSort orders by the column + its own filed_at tiebreaker
    // (shared semantics with the admin queue); created_at desc appended as
    // the final stable tiebreaker, mirroring the movements loader.
    query = applyRequestSort(query, params.sort).order('created_at', { ascending: false })
  } else {
    // Default sort is created_at desc — it MUST match the jump head-count's
    // .gt('created_at', …) above, or the computed page wouldn't contain the row.
    query = query.order('created_at', { ascending: false })
  }
  const from = (page - 1) * params.pageSize
  query = query.range(from, from + params.pageSize - 1)

  const { data: rowsRaw, count } = await query
  const rawRows = (rowsRaw ?? []) as any[]

  // ── Submitter name fan-out (replicates the admin queue page) ──────────
  // filing_supervisor_id is auth.users.id. We can't PostgREST-embed profiles
  // via that column (the FK targets auth.users, not profiles): resolve via
  // employees.user_id first, then profiles fallback (shared resolveUserNames,
  // chunk-safe), plus the admin user-id set for the "Admin" submitter badge.
  // Coguard votes (swap/consec rows only) batch in parallel.
  const submitterAuthIds = Array.from(
    new Set(rawRows.map((r) => r.filing_supervisor_id).filter(Boolean) as string[]),
  )
  const voteIds = rawRows
    .filter((r) => r.request_type === 'swap_day_off' || r.request_type === 'consecutive_day_off')
    .map((r) => String(r.id))

  const [userIdToName, adminUserIds, voteMap] = await Promise.all([
    resolveUserNames(supabase, submitterAuthIds),
    loadAdminIdSet(supabase, submitterAuthIds),
    getCoguardVoteSummaries(voteIds),
  ])

  // ── raw → RequestRecordsRow (replicates the admin page's mapRows) ─────
  const rows: RequestRecordsRow[] = rawRows.map((r) => {
    const submitterId = r.filing_supervisor_id ? String(r.filing_supervisor_id) : null
    const attachments = (r.request_letter_url ? 1 : 0) + (r.proof_ticket_url ? 1 : 0)
    return {
      id:                 String(r.id),
      request_type:       r.request_type,
      status:             r.status,
      guard_id:           String(r.subject_guard_id),
      guard_full_name:    r.guard_full_name ?? '—',
      guard_code:         r.guard_code ?? '',
      guard_position:     r.guard_position ?? '',
      guard_photo_url:    r.guard_photo_url ?? null,
      detachment_id:      r.detachment_id ? String(r.detachment_id) : null,
      detachment_name:    r.detachment_name ?? null,
      start_date:         String(r.start_date),
      end_date:           r.end_date ? String(r.end_date) : null,
      filed_at:           String(r.filed_at),
      updated_at:         null,   // no edit time here: created_at is the insert time, not an edit (issue #55)
      reason:             r.reason ? String(r.reason) : null,
      admin_note:         r.admin_note ? String(r.admin_note) : null,
      attachment_count:   attachments,
      submitted_by_name:  submitterId ? (userIdToName.get(submitterId) ?? '—') : '—',
      submitted_by_admin: submitterId ? adminUserIds.has(submitterId) : false,
      edited_by_name:     null,
      edited_by_is_admin: false,
      approval_snapshot:  approvalSnapshotOf(r),   // RAW columns ('' stays '', a null end_date stays null), unlike reason / end_date above
      // Portal-only fields (owner check + revise-payload pre-fill).
      filing_supervisor_id:      submitterId,
      date_submitted:            String(r.date_submitted),
      location_during_leave:     r.location_during_leave ?? null,
      unused_recruit_benefit:    r.unused_recruit_benefit ?? null,
      supervisor_recommendation: r.supervisor_recommendation ?? null,
      supervisor_reason:         r.supervisor_reason ?? null,
      supervisor_remarks:        r.supervisor_remarks ?? null,
    }
  })

  const voteCounts: Record<string, CoguardVoteCounts> = Object.fromEntries(voteMap)

  return { rows, total: count ?? 0, page, voteCounts }
}

// Admin-badge set — profiles.roles overlapping the admin tier (ADMIN_TIER_ROLES), chunked .in() (URL-length
// rule). Same lookup the admin queue page inlines for its submitter badge.
async function loadAdminIdSet(supabase: any, userIds: string[]): Promise<Set<string>> {
  if (!userIds.length) return new Set()
  const profs = await selectInChunks<{ id: string }>(
    userIds,
    (chunk) => supabase.from('profiles').select('id').in('id', chunk).overlaps('roles', [...ADMIN_TIER_ROLES]),
  )
  return new Set(profs.map((p) => p.id))
}
