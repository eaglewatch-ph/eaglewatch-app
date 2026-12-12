// lib/dashboard/actions/critical-incidents.ts
// Counts + drill-in list for the Critical Incidents pill.
//
// "Critical Incidents" = rows in `sa_critical_incidents`. Two MUTUALLY-
// EXCLUSIVE buckets the admin needs to act on, mirroring the
// /dashboard/reports/securityassistant/critical-incident page split:
//   1. Active                — is_resolved = false (case still open in the
//                              field)
//   2. Resolved, awaiting    — is_resolved = true AND review_status =
//      the client email        'pending' (SA closed it; admin still owes
//                              the review + email)
//
// The two counters are read from ci_stats_now's `tiles.open` / `tiles.awaiting_email`
// (the same RPC the Statistics board and the morning digest use — the pill can no
// longer disagree with either). getCriticalIncidentsDetails() keeps its own direct
// queries for the drill-in lists; ci_stats_now's `stage` and this table's
// is_resolved/review_status columns are two independent representations kept in
// step by app code only (no DB constraint) — verified to agree on every live row
// 2026-09-07 (D18e), so the swap changes no number today.
//
// Severity is `red` when there's any unreviewed item OR any active red
// incident (criticality red == highest tier). `amber` when there's any
// pending bucket. `green` when both are zero.
'use server'
import { createClient } from '@/lib/supabase/server'
import { requireAdmin } from '@/lib/auth'
import { incidentViewPath } from '@/lib/reports/incident-deeplink'
import { fetchCiStatsNow } from '@/lib/ci-stats/query'
import { projectCiStatsNowForViewer } from '@/lib/ci-stats/viewer-projection'

export type CriticalIncidentSummary = {
  activeCount: number             // is_resolved = false
  awaitingReviewCount: number     // review_status = 'pending'
  state: 'green' | 'amber' | 'red'
  href: string                    // where to open the queue
}

export type CriticalIncidentItem = {
  id: string
  ref: string | null
  type: string | null
  risk: string | null
  incidentDateIso: string | null
  createdAtIso: string | null
  resolvedAtIso: string | null
  status: string | null           // 'unresolved' | 'resolved'
  reviewStatus: string | null     // 'pending' | 'approved'
  detachmentName: string | null
  saName: string | null           // SA who filed the report
  daysPending: number             // active: days since filed; review: days since resolved
  href: string
}

export type CriticalIncidentDetails = {
  active: CriticalIncidentItem[]
  awaitingReview: CriticalIncidentItem[]
  activeTotal: number
  awaitingReviewTotal: number
  viewAllHref: string
}

const PAGE_HREF = '/dashboard/reports/securityassistant/critical-incident'
const TOP_N = 10

export async function getCriticalIncidentsSummary(): Promise<CriticalIncidentSummary> {
  await requireAdmin()
  const supabase = await createClient()

  // Through lib/ci-stats/query.ts rather than a hand-rolled `.rpc()`. This was
  // the FOURTH reader of `ci_stats_now` and the only one outside the fence: no
  // guard could see it (scripts/check-stats-viewer-projection.mjs derives its
  // boundary set from who imports the query module), and it hand-rolled the
  // error branch without the `status === 0` arm, so a network failure — which
  // supabase-js RESOLVES rather than throws — surfaced as an empty message
  // instead of "Network error loading the board".
  //
  // The projection is an identity and `requireAdmin()` above throws for anyone
  // who is not an admin, so `true` is not an assumption — it is the only way
  // execution reaches this line. It is here so the file is INSIDE the fence: the
  // day a board field becomes admin-only, this reader is found by the same
  // mechanism as the other three instead of by remembering it exists.
  const board = projectCiStatsNowForViewer(await fetchCiStatsNow(supabase, {}), true)
  const tiles = board.tiles
  const activeCount = tiles.open
  const awaitingReviewCount = tiles.awaiting_email
  const state: CriticalIncidentSummary['state'] =
    activeCount === 0 && awaitingReviewCount === 0 ? 'green'
      : activeCount >= 5 ? 'red'
      : awaitingReviewCount >= 10 ? 'red'
      : 'amber'

  return { activeCount, awaitingReviewCount, state, href: PAGE_HREF }
}

export async function getCriticalIncidentsDetails(): Promise<CriticalIncidentDetails> {
  await requireAdmin()
  const supabase = await createClient()

  // Two parallel reads — top N of each bucket. We pull `created_at` and
  // `resolved_at` so the UI can show how long each item has been sitting
  // (filed-not-resolved for active; resolved-not-reviewed for review).
  // SA name embeds via the `sa_id` FK on employees.
  const selectFields = `id, incident_ref, incident_type, risk_category, status,
                        review_status, incident_date, created_at, resolved_at,
                        detachments(name),
                        sa:employees!sa_id(full_name)`
  const [activeResult, reviewResult] = await Promise.all([
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (supabase as any).from('sa_critical_incidents')
      .select(selectFields, { count: 'exact' })
      .eq('is_resolved', false)
      .is('deleted_at', null)
      .order('incident_date', { ascending: false })
      .limit(TOP_N),
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (supabase as any).from('sa_critical_incidents')
      .select(selectFields, { count: 'exact' })
      .eq('is_resolved', true)
      .eq('review_status', 'pending')
      .is('deleted_at', null)
      .order('resolved_at', { ascending: false })
      .limit(TOP_N),
  ])

  if (activeResult.error) throw new Error(`Critical incidents — active list failed: ${activeResult.error.message}`)
  if (reviewResult.error) throw new Error(`Critical incidents — review list failed: ${reviewResult.error.message}`)

  type Row = {
    id: string
    incident_ref: string | null
    incident_type: string | null
    risk_category: string | null
    status: string | null
    review_status: string | null
    incident_date: string | null
    created_at: string | null
    resolved_at: string | null
    detachments: { name: string | null } | null
    sa: { full_name: string | null } | null
  }

  function daysSince(iso: string | null): number {
    if (!iso) return 0
    const t = new Date(iso).getTime()
    if (!Number.isFinite(t)) return 0
    return Math.max(0, Math.floor((Date.now() - t) / (24 * 60 * 60 * 1000)))
  }

  function toItem(r: Row, bucket: 'active' | 'review'): CriticalIncidentItem {
    // Active = days since the SA filed it (created_at).
    // Review = days since the SA closed it (resolved_at). Fall back to
    // created_at if resolved_at is missing (older rows pre-dating the
    // resolved_at column).
    const anchorIso = bucket === 'active'
      ? r.created_at
      : (r.resolved_at ?? r.created_at)
    return {
      id: r.id,
      ref: r.incident_ref,
      type: r.incident_type,
      risk: r.risk_category,
      incidentDateIso: r.incident_date,
      createdAtIso: r.created_at,
      resolvedAtIso: r.resolved_at,
      status: r.status,
      reviewStatus: r.review_status,
      detachmentName: r.detachments?.name ?? null,
      saName: r.sa?.full_name ?? null,
      daysPending: daysSince(anchorIso),
      // Open the quick-look sheet on the queue (not the full editor) — a fast
      // glance from the dashboard, with the editor one click further in.
      href: incidentViewPath(r.id),
    }
  }

  return {
    active: ((activeResult.data ?? []) as Row[]).map(r => toItem(r, 'active')),
    awaitingReview: ((reviewResult.data ?? []) as Row[]).map(r => toItem(r, 'review')),
    activeTotal: (activeResult.count as number | null) ?? 0,
    awaitingReviewTotal: (reviewResult.count as number | null) ?? 0,
    viewAllHref: PAGE_HREF,
  }
}
