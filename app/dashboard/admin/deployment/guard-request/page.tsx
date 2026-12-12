// app/dashboard/admin/deployment/guard-request/page.tsx
//
// Server component. Reads URL params, fetches per-status pages in parallel,
// computes SLA metrics, and hands a typed config + sections payload to
// QueuePageShell via the GuardRequestClient wrapper. All filtering / sorting
// state lives in the URL so navigation is shareable.
//
// Server component. Three URL-driven tabs share this route:
//   - ?tab=queue (default) — 30-day rolling window via created_at cutoff for approved/cancelled;
//                             pending and flagged always show (queueCutoffApplies)
//   - ?tab=all              — full history, no cutoff
//   - ?tab=calendar         — per-guard horizon grid (approved requests only)
//
// Tabs nav is rendered above the shell content; filter params (q/type/det/
// per_page) are preserved across tab switches; per-status pagination
// (*_page) resets on tab change.
//
// Search strategy: when `q` is present we swap the employees embed to
// `!inner` so PostgREST's `referencedTable` filter actually narrows parent
// rows (without `!inner`, embedded-resource filters only mask the embedded
// payload; the parent row still appears). Rows with a null subject_guard_id
// are data anomalies and would never match a name search anyway.

import { redirect } from 'next/navigation'
import { resolvePageDefaultRedirect } from '@/lib/queue-views/page-defaults'
import { headers } from 'next/headers'
import { requireAdmin } from '@/lib/auth'
import { getAdminAccess, canEditSection } from '@/lib/admin-rbac/access'
import { createClient } from '@/lib/supabase/server'
import { selectInChunks } from '@/lib/supabase/chunked-in'
import { tokenizeEmployeeSearch } from '@/lib/employee-search-tokens'
import { parseSort } from '@/lib/queue-page/sort'
import { applyRequestSort } from '@/lib/guard-requests/sort'

// Next.js 15 caches GET fetch responses by default — Supabase JS uses GET
// for `.from().select()` calls, so without an opt-out the per-status section
// queries get stale after inserts/updates. The SLA RPC is a POST (not
// cached) so the metrics strip stayed current; only the section tables drifted.
// Match Guard Movement's page which sets the same flag.
export const dynamic = 'force-dynamic'
import { getQueueMetrics } from '@/lib/guard-requests/queries'
import GuardRequestClient from './GuardRequestClient'
import GuardRequestTabsNav from './GuardRequestTabsNav'
import CalendarBranch from './CalendarBranch'
import QuickFileNewButton from '@/components/quick-file/QuickFileNewButton'
import {
  REQUEST_STATUS_TAXONOMY,
  buildGuardRequestMetrics,
  queueCutoffApplies,
  type GuardRequestQueueRow,
} from './guard-request-config'
import type { RequestStatus } from '@/lib/guard-requests/types'
import { approvalSnapshotOf } from '@/lib/guard-requests/approval-snapshot'
import type { StatusTaxonomyEntry } from '@/components/admin/queue-page/types'
import { getRequestNow } from '@/lib/datetime/request-now'
import { ADMIN_TIER_ROLES } from '@/lib/roles'

export const metadata = { title: 'Guard Requests' }


const ALL_STATUSES: RequestStatus[] = ['pending', 'flagged', 'approved', 'cancelled']

const PER_PAGE_OPTIONS = [5, 10, 25, 50, 100] as const

function parsePerPage(raw: string | undefined, fallback: number): number {
  const n = parseInt(raw ?? '', 10)
  if ((PER_PAGE_OPTIONS as readonly number[]).includes(n)) return n
  return fallback
}

function parsePage(raw: string | undefined): number {
  const n = parseInt(raw ?? '1', 10)
  return Number.isFinite(n) && n > 0 ? n : 1
}

// Map the taxonomy id back to the StatusTaxonomyEntry for a given status.
// Keeps the sections payload self-contained for the client wrapper.
const TAXONOMY_BY_STATUS = Object.fromEntries(
  REQUEST_STATUS_TAXONOMY.map((t) => [t.id, t]),
) as Record<RequestStatus, StatusTaxonomyEntry>

// applyRequestSort (?sort=key:dir → ORDER BY on the view's plain columns,
// filed_at desc default/tiebreaker) moved to lib/guard-requests/sort.ts so
// the scoped portal reader (lib/guard-requests/records-query.ts) and the
// portal table headers share one sort-key contract.

type SearchParams = Promise<{
  tab?: string
  q?: string
  type?: string
  det?: string
  days?: string
  per_page?: string
  pending_page?: string
  flagged_page?: string
  approved_page?: string
  cancelled_page?: string
  sort?: string
}>

export default async function GuardRequestPage({
  searchParams,
}: {
  searchParams: SearchParams
}) {
  // Auth gate — redirects to /login if not an admin.
  await requireAdmin()

  // Classification axis, computed ONCE server-side and threaded down. Every
  // write action on this queue (approveRequest / flagRequest / unflagRequest /
  // bulkTransitionRequests / postComment / materializeNow) pairs its role gate
  // with requireSectionEdit('deployment'), so a read-only-deployment admin
  // would otherwise see live buttons that fail on click. requireAdmin() above
  // means every viewer here is an admin, so canEditSection is the right
  // narrowing (no non-admin pass-through case to preserve). Mirrors
  // guard-movement/tracker/page.tsx.
  const canEdit = canEditSection(await getAdminAccess(), 'deployment')

  const sp = await searchParams
  const __defaultQuery = await resolvePageDefaultRedirect('guard-request', sp as Record<string, string | string[] | undefined>)
  if (__defaultQuery) redirect(`/dashboard/admin/deployment/guard-request?${__defaultQuery}`)

  // Tab routing — three views on the same route, differentiated by ?tab=.
  // Invalid values clamp to 'queue' (the default).
  const tab: 'queue' | 'all' | 'calendar' =
    sp.tab === 'all' || sp.tab === 'calendar' ? sp.tab : 'queue'

  // 30-day cutoff for the queue tab's approved/cancelled sections (queueCutoffApplies). All Requests tab shows full history.
  const cutoffIso = new Date(getRequestNow() - 30 * 24 * 60 * 60 * 1000).toISOString()

  // Detachment filter — shared by calendar and queue/all tabs.
  const detachmentId = sp.det?.trim() || null

  // Calendar branch: per-guard horizon grid showing approved requests.
  if (tab === 'calendar') {
    const daysAhead = Math.min(60, Math.max(7, Number(sp.days) || 30))
    return (
      <div className="px-6 py-6">
        <nav className="text-xs text-gray-500 mb-2">
          Deployment › <strong>Guard Request</strong>
        </nav>
        <div className="space-y-3">
          <GuardRequestTabsNav active={tab} searchParams={sp as Record<string, string | undefined>} />
          <div className="flex items-center justify-between gap-3">
            <h1 className="text-xl font-semibold text-gray-900">Guard Requests</h1>
            <QuickFileNewButton kind="request" audience="admin" label="New Request" lockKind={!canEdit} />
          </div>
          <CalendarBranch detachmentId={detachmentId} daysAhead={daysAhead} />
        </div>
      </div>
    )
  }

  // Viewport-aware per_page default. Mobile gets 5; desktop gets 10. Once the
  // user picks a size via the per-page selector the URL carries it and UA is
  // ignored. We never re-snap mid-session.
  const ua = (await headers()).get('user-agent') ?? ''
  const isMobile = /Mobi|Android|iPhone|iPad|iPod/i.test(ua)
  const defaultPerPage = isMobile ? 5 : 10
  const perPage = parsePerPage(sp.per_page, defaultPerPage)

  const pageByStatus: Record<RequestStatus, number> = {
    pending:   parsePage(sp.pending_page),
    flagged:   parsePage(sp.flagged_page),
    approved:  parsePage(sp.approved_page),
    cancelled: parsePage(sp.cancelled_page),
  }

  const searchTerm = sp.q?.trim() ?? ''
  // Tokenize on whitespace so first-then-last order ("Zufono Digu") still
  // matches the stored "Digu, Zufono C." format. The tokenizer also strips
  // rank prefixes (SG / SO / ...), escapes ILIKE wildcards, and removes
  // commas / parens that would break PostgREST's `.or()` parser.
  const searchTokens = tokenizeEmployeeSearch(searchTerm)
  const hasSearch = searchTokens.length > 0

  const supabase = await createClient()

  function buildQuery(status: RequestStatus) {
    const page = pageByStatus[status]
    const offset = (page - 1) * perPage
    const to = offset + perPage - 1

    // Read from the v_guard_request_queue view, which flattens the guard +
    // detachment display names onto the row (guard_full_name / guard_code /
    // guard_position / guard_photo_url / detachment_name). This lets the A–Z
    // name sorts ORDER BY a real column and lets search hit the parent rows
    // directly — no more PostgREST to-one embed (which couldn't be ordered by,
    // and needed the !inner toggle to narrow on search).
    //
    // Note: filing_supervisor_id's FK targets auth.users (not profiles), so the
    // submitter name is still fan-out-resolved below from
    // filing_supervisor_id → employees.user_id → profiles fallback, mirroring
    // the Guard Movement pattern at app/.../guard-movement/page.tsx.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let q = (supabase as any)
      .from('v_guard_request_queue')
      .select(
        `id, request_type, status, subject_guard_id, filing_supervisor_id, detachment_id,
        start_date, end_date, filed_at, created_at, reason, admin_note,
        request_letter_url, proof_ticket_url,
        guard_full_name, guard_code, guard_position, guard_photo_url, detachment_name`,
        { count: 'exact' },
      )
      .eq('status', status)
      .range(offset, to)

    // Column sort (?sort=key:dir); defaults to newest-first inside the helper.
    q = applyRequestSort(q, parseSort(sp.sort))

    if (queueCutoffApplies(tab, status)) q = q.gte('created_at', cutoffIso)
    if (detachmentId) q = q.eq('detachment_id', detachmentId)
    if (sp.type)     q = q.eq('request_type', sp.type)

    if (hasSearch) {
      // Each token must match guard_code OR guard_full_name on the row; multiple
      // .or() calls AND together. Repeating per-token is what enables
      // "Zufono Digu" → "Digu, Zufono C." matching.
      for (const t of searchTokens) {
        q = q.or(`guard_code.ilike.%${t}%,guard_full_name.ilike.%${t}%`)
      }
    }

    return q
  }

  // Rolling 7-day UTC window. PHT-vs-UTC boundary drift (±8h) is acceptable
  // for this soft display metric — admins reading "Approved this week" don't
  // need it pinned to PHT midnight.
  const sevenDaysAgo = new Date(getRequestNow() - 7 * 24 * 60 * 60 * 1000).toISOString()

  // Parallelize all data fetches: 4 status pages + queue metrics + approved-
  // this-week count. Six round-trips, all independent.
  const [pendingRes, flaggedRes, approvedRes, cancelledRes, queueMetrics, approvedWeekRes] =
    await Promise.all([
      buildQuery('pending'),
      buildQuery('flagged'),
      buildQuery('approved'),
      buildQuery('cancelled'),
      getQueueMetrics(),
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (supabase as any)
        .from('guard_requests')
        .select('id', { count: 'exact', head: true })
        .eq('status', 'approved')
        .gte('approved_at', sevenDaysAgo),
    ])

  const countByStatus: Record<RequestStatus, number> = {
    pending:   pendingRes.count ?? 0,
    flagged:   flaggedRes.count ?? 0,
    approved:  approvedRes.count ?? 0,
    cancelled: cancelledRes.count ?? 0,
  }

  const rawByStatus: Record<RequestStatus, unknown[]> = {
    pending:   pendingRes.data ?? [],
    flagged:   flaggedRes.data ?? [],
    approved:  approvedRes.data ?? [],
    cancelled: cancelledRes.data ?? [],
  }

  // ── Submitter name fan-out ────────────────────────────────────────────────
  // filing_supervisor_id is auth.users.id. We can't PostgREST-embed profiles
  // via that column (the FK targets auth.users, not profiles). Mirror the
  // Guard Movement pattern: collect distinct auth ids, look them up via
  // employees.user_id first, then profiles fallback for accounts without an
  // employee row. Also collect the admin user-id set so the submitter cell
  // can surface an "Admin" badge when the filing supervisor is an admin.
  const allRawRows = [
    ...rawByStatus.pending,
    ...rawByStatus.flagged,
    ...rawByStatus.approved,
    ...rawByStatus.cancelled,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  ] as any[]
  const submitterAuthIds = Array.from(new Set(
    allRawRows.map((r) => r.filing_supervisor_id).filter(Boolean) as string[],
  ))
  const userIdToName = new Map<string, string>()
  const adminUserIds = new Set<string>()
  if (submitterAuthIds.length) {
    // Chunked .in() — guards against the >100-UUID URL-truncation rule
    // (CLAUDE.md) when many distinct supervisors file across sections.
    const empsByUser = await selectInChunks<{ user_id: string | null; full_name: string | null }>(
      submitterAuthIds,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (chunk) => (supabase as any).from('employees').select('user_id, full_name').in('user_id', chunk),
    )
    for (const e of empsByUser) {
      if (e.user_id && !userIdToName.has(e.user_id) && e.full_name) {
        userIdToName.set(e.user_id, e.full_name)
      }
    }
    const missing = submitterAuthIds.filter((id) => !userIdToName.has(id))
    if (missing.length) {
      const profs = await selectInChunks<{ id: string; first_name: string | null; last_name: string | null; email: string | null }>(
        missing,
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (chunk) => (supabase as any).from('profiles').select('id, first_name, last_name, email').in('id', chunk),
      )
      for (const p of profs) {
        const name = [p.first_name, p.last_name].filter(Boolean).join(' ').trim() || p.email || '(unnamed)'
        userIdToName.set(p.id, name)
      }
    }
    // Admin badge — profiles.roles overlapping the admin tier (chunked .in()).
    const adminProfiles = await selectInChunks<{ id: string }>(
      submitterAuthIds,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (chunk) => (supabase as any).from('profiles').select('id').in('id', chunk).overlaps('roles', [...ADMIN_TIER_ROLES]),
    )
    for (const p of adminProfiles) {
      adminUserIds.add(p.id)
    }
  }

  // Map raw PostgREST rows → typed GuardRequestQueueRow for the shell.
  function mapRows(status: RequestStatus): GuardRequestQueueRow[] {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return (rawByStatus[status] as any[]).map((r) => {
      // Guard + detachment names come flattened from v_guard_request_queue.
      const submitterId   = r.filing_supervisor_id ? String(r.filing_supervisor_id) : null
      const submitterName = submitterId ? (userIdToName.get(submitterId) ?? '—') : '—'
      const submitterAdmin = submitterId ? adminUserIds.has(submitterId) : false
      const attachments =
        (r.request_letter_url ? 1 : 0) +
        (r.proof_ticket_url   ? 1 : 0)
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
        updated_at:         r.created_at && r.created_at !== r.filed_at ? String(r.created_at) : null,
        reason:             r.reason ? String(r.reason) : null,
        admin_note:         r.admin_note ? String(r.admin_note) : null,
        attachment_count:   attachments,
        submitted_by_name:  submitterName,
        submitted_by_admin: submitterAdmin,
        edited_by_name:     null,
        edited_by_is_admin: false,
        approval_snapshot:  approvalSnapshotOf(r),
      } satisfies GuardRequestQueueRow
    })
  }

  const sections = ALL_STATUSES.map((status) => ({
    taxonomy:  TAXONOMY_BY_STATUS[status],
    rows:      mapRows(status),
    totalRows: countByStatus[status],
    page:      pageByStatus[status],
    perPage,
  }))

  const metrics = buildGuardRequestMetrics({
    pendingCount:      queueMetrics.open_count,
    oldestPendingDays: queueMetrics.oldest_pending_days,
    approvedThisWeek:  approvedWeekRes.count ?? 0,
  })

  // ── CSV export params (full filtered list) ───────────────────────────────
  // Export rows are fetched on demand (click) via a server action, not eagerly
  // serialized into every page render. Mirror the loader's filter keys.
  const exportParams = { tab: sp.tab, q: sp.q, type: sp.type, det: sp.det }

  return (
    <div className="px-6 py-6">
      <nav className="text-xs text-gray-500 mb-2">
        Deployment › <strong>Guard Request</strong>
      </nav>

      <div className="space-y-3">
        <GuardRequestTabsNav active={tab} searchParams={sp as Record<string, string | undefined>} />
        <GuardRequestClient
          sections={sections}
          metrics={metrics}
          initialQ={searchTerm}
          initialType={sp.type ?? null}
          initialDetachment={detachmentId}
          perPage={perPage}
          exportParams={exportParams}
          sortRaw={sp.sort ?? null}
          canEdit={canEdit}
        />
      </div>
    </div>
  )
}
