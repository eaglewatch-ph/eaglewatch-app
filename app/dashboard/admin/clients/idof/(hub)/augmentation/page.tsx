// app/dashboard/admin/clients/idof/(hub)/augmentation/page.tsx
//
// Server component. Admin review queue for Augmentation Reports, rebuilt on
// QueuePageShell (PR5b Task 5b-10). Reads URL params, fetches five per-state
// pages in parallel (count + rows in one PostgREST round-trip each, mirroring
// app/dashboard/admin/deployment/guard-request/page.tsx), resolves guard /
// detachment / filer display names via selectInChunks, computes each row's
// derived shell state server-side (deriveAugmentationState), and hands a
// plain-data `sections` payload to AugmentationQueueClient.
//
// RSC boundary: everything below is plain serializable data + string keys.
// No function crosses into AugmentationQueueClient — the QueuePageConfig
// (with its render fns / onTransition / bulkActions) is assembled entirely
// inside that 'use client' file.

import { headers } from 'next/headers'
import { requireAdmin } from '@/lib/auth'
import { getAdminAccess, canEditSection } from '@/lib/admin-rbac/access'
import { createClient } from '@/lib/supabase/server'
import { selectInChunks } from '@/lib/supabase/chunked-in'
import { deriveAugmentationState, type AugmentationShellState } from '@/lib/augmentation/derived'
import { AUGMENTATION_STATUS_TAXONOMY, type AugmentationQueueRow } from './augmentation-queue-config'
import AugmentationQueueClient from './AugmentationQueueClient'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'

export const metadata = { title: 'Augmentation Reports' }


// Next.js 15 caches GET fetch responses by default — without this flag the
// per-status section queries could serve stale data right after an
// approve/reject write. Matches Guard Request / Guard Movement.
export const dynamic = 'force-dynamic'

const ALL_STATES: AugmentationShellState[] = ['pending', 'awaiting_closeout', 'active', 'completed', 'rejected']

const TAXONOMY_BY_STATE = Object.fromEntries(
  AUGMENTATION_STATUS_TAXONOMY.map((t) => [t.id, t]),
) as Record<AugmentationShellState, (typeof AUGMENTATION_STATUS_TAXONOMY)[number]>

const STATE_PAGE_PARAM: Record<AugmentationShellState, string> = {
  pending: 'pending_page',
  awaiting_closeout: 'awaiting_closeout_page',
  active: 'active_page',
  completed: 'completed_page',
  rejected: 'rejected_page',
}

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

type SearchParams = Promise<{
  kind?: string
  det?: string
  from?: string
  to?: string
  per_page?: string
  pending_page?: string
  awaiting_closeout_page?: string
  active_page?: string
  completed_page?: string
  rejected_page?: string
}>

export default async function AugmentationReportsPage({
  searchParams,
}: {
  searchParams: SearchParams
}) {
  // Defense-in-depth — the layout already gates this route via
  // requireAdminSection('reports-admin'); this matches the Guard Request
  // page's belt-and-suspenders requireAdmin() call.
  await requireAdmin()

  const sp = await searchParams

  const ua = (await headers()).get('user-agent') ?? ''
  const isMobile = /Mobi|Android|iPhone|iPad|iPod/i.test(ua)
  const defaultPerPage = isMobile ? 5 : 10
  const perPage = parsePerPage(sp.per_page, defaultPerPage)

  const pageByState: Record<AugmentationShellState, number> = {
    pending: parsePage(sp.pending_page),
    awaiting_closeout: parsePage(sp.awaiting_closeout_page),
    active: parsePage(sp.active_page),
    completed: parsePage(sp.completed_page),
    rejected: parsePage(sp.rejected_page),
  }

  const detachmentId = sp.det?.trim() || null
  const kindFilter = sp.kind === 'augmentation' || sp.kind === 'temporary_reduction' ? sp.kind : null
  const fromDate = sp.from?.trim() || null
  const toDate = sp.to?.trim() || null

  const today = getRequestTodayPHT()
  const supabase = await createClient()

  function buildQuery(state: AugmentationShellState) {
    const page = pageByState[state]
    const offset = (page - 1) * perPage
    const to = offset + perPage - 1

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let q = (supabase as any)
      .from('augmentation_reports')
      .select(
        `id, submitted_by, detachment_id, report_date, end_date, shift, augmenting_guard_id,
         covered_guard_id, reason, hours, photo_urls, report_kind, guards_count, review_status,
         reviewer_id, reviewed_at, reviewer_notes, completed_at, completed_by, idof_entry_id, created_at,
         last_nudged_at, tenant_name, jrf_signed_on`,
        { count: 'exact' },
      )
      .order('created_at', { ascending: false })
      .range(offset, to)

    switch (state) {
      case 'pending':
        q = q.eq('review_status', 'pending')
        break
      case 'active':
        // "Active" = approved AND still within its window. end_date is never
        // NULL post-insert (augmentation_reports_default_end_date trigger
        // defaults it to report_date) — see lib/augmentation/derived.ts.
        q = q.eq('review_status', 'approved').gte('end_date', today).is('completed_at', null)
        break
      case 'awaiting_closeout':
        q = q.eq('review_status', 'approved').lt('end_date', today).is('completed_at', null)
        break
      case 'completed':
        q = q.eq('review_status', 'completed')
        break
      case 'rejected':
        q = q.eq('review_status', 'rejected')
        break
    }

    if (detachmentId) q = q.eq('detachment_id', detachmentId)
    if (kindFilter) q = q.eq('report_kind', kindFilter)
    if (fromDate) q = q.gte('report_date', fromDate)
    if (toDate) q = q.lte('report_date', toDate)

    return q
  }

  // Five parallel round-trips — each combines the exact count + the current
  // page's rows in one PostgREST request (mirrors the Guard Request queue;
  // more efficient than a separate head:true count query).
  const [pendingRes, awaitingCloseoutRes, activeRes, completedRes, rejectedRes] = await Promise.all(
    ALL_STATES.map((s) => buildQuery(s)),
  )

  const resByState: Record<AugmentationShellState, { data: unknown[] | null; count: number | null }> = {
    pending: pendingRes,
    awaiting_closeout: awaitingCloseoutRes,
    active: activeRes,
    completed: completedRes,
    rejected: rejectedRes,
  }

  const rawByState: Record<AugmentationShellState, any[]> = {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    pending: (pendingRes.data ?? []) as any[],
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    awaiting_closeout: (awaitingCloseoutRes.data ?? []) as any[],
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    active: (activeRes.data ?? []) as any[],
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    completed: (completedRes.data ?? []) as any[],
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    rejected: (rejectedRes.data ?? []) as any[],
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const allRawRows: any[] = ALL_STATES.flatMap((s) => rawByState[s])

  // ── Name fan-out (chunked .in(), ≤50 ids/request — CLAUDE.md hard rule) ──
  const guardIds = Array.from(
    new Set(
      allRawRows.flatMap((r) => [r.augmenting_guard_id, r.covered_guard_id]).filter(Boolean) as string[],
    ),
  )
  const detIds = Array.from(new Set(allRawRows.map((r) => r.detachment_id).filter(Boolean) as string[]))
  const filerAuthIds = Array.from(new Set(allRawRows.map((r) => r.submitted_by).filter(Boolean) as string[]))

  const [guardRows, detRows] = await Promise.all([
    // detachment_id (home detachment) is also selected here — PR5c Task 5c-7
    // needs it to decide whether the augmenting guard is based at a different
    // site than the augmentation (offer the borrowed-movement deep-link).
    selectInChunks<{ id: string; full_name: string | null; detachment_id: string | null }>(
      guardIds,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (chunk) => (supabase as any).from('employees').select('id, full_name, detachment_id').in('id', chunk),
    ),
    selectInChunks<{ id: string; name: string | null }>(
      detIds,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (chunk) => (supabase as any).from('detachments').select('id, name').in('id', chunk),
    ),
  ])
  const guardNameById = new Map(guardRows.map((g) => [g.id, g.full_name ?? '—']))
  const guardHomeDetById = new Map(guardRows.map((g) => [g.id, g.detachment_id ? String(g.detachment_id) : null]))
  const detNameById = new Map(detRows.map((d) => [d.id, d.name ?? '—']))

  // Filer name: submitted_by is auth.users.id — resolve via
  // employees.user_id first, then profiles fallback (mirrors Guard Request /
  // Guard Movement's submitter pattern; filing supervisors without a linked
  // employees row still get a readable name).
  const filerNameByUserId = new Map<string, string>()
  if (filerAuthIds.length) {
    const empsByUser = await selectInChunks<{ user_id: string | null; full_name: string | null }>(
      filerAuthIds,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (chunk) => (supabase as any).from('employees').select('user_id, full_name').in('user_id', chunk),
    )
    for (const e of empsByUser) {
      if (e.user_id && !filerNameByUserId.has(e.user_id) && e.full_name) {
        filerNameByUserId.set(e.user_id, e.full_name)
      }
    }
    const missing = filerAuthIds.filter((id) => !filerNameByUserId.has(id))
    if (missing.length) {
      const profs = await selectInChunks<{ id: string; first_name: string | null; last_name: string | null; full_name: string | null }>(
        missing,
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (chunk) => (supabase as any).from('profiles').select('id, first_name, last_name, full_name').in('id', chunk),
      )
      for (const p of profs) {
        const name = [p.first_name, p.last_name].filter(Boolean).join(' ').trim() || p.full_name || '(unnamed)'
        filerNameByUserId.set(p.id, name)
      }
    }
  }

  // ── Map raw PostgREST rows → typed AugmentationQueueRow ─────────────────
  function mapRows(state: AugmentationShellState): AugmentationQueueRow[] {
    return rawByState[state].map((r) => {
      const guardId = r.augmenting_guard_id ? String(r.augmenting_guard_id) : null
      const coveredId = r.covered_guard_id ? String(r.covered_guard_id) : null
      const filerId = r.submitted_by ? String(r.submitted_by) : null
      return {
        id: String(r.id),
        // Derived server-side (plain string) — never a function across the
        // server→client boundary.
        state: deriveAugmentationState(
          { review_status: r.review_status, end_date: r.end_date, completed_at: r.completed_at },
          today,
        ),
        report_kind: r.report_kind === 'temporary_reduction' ? 'temporary_reduction' : 'augmentation',
        detachment_id: String(r.detachment_id),
        detachment_name: detNameById.get(String(r.detachment_id)) ?? '—',
        guard_id: guardId,
        guard_name: guardId ? (guardNameById.get(guardId) ?? '—') : null,
        augmenting_guard_home_detachment_id: guardId ? (guardHomeDetById.get(guardId) ?? null) : null,
        covered_guard_id: coveredId,
        covered_name: coveredId ? (guardNameById.get(coveredId) ?? '—') : null,
        report_date: String(r.report_date),
        end_date: r.end_date ? String(r.end_date) : null,
        shift: r.shift === 'night' ? 'night' : 'day',
        hours: r.hours != null ? Number(r.hours) : null,
        guards_count: r.guards_count != null ? Number(r.guards_count) : 1,
        reason: r.reason ? String(r.reason) : '',
        tenant_name: r.tenant_name ? String(r.tenant_name) : null,
        jrf_signed_on: r.jrf_signed_on ? String(r.jrf_signed_on) : null,
        photo_urls: Array.isArray(r.photo_urls) ? (r.photo_urls as string[]) : [],
        filer_id: filerId,
        filer_name: filerId ? (filerNameByUserId.get(filerId) ?? '—') : '—',
        created_at: String(r.created_at),
        reviewer_notes: r.reviewer_notes ? String(r.reviewer_notes) : null,
        reviewed_at: r.reviewed_at ? String(r.reviewed_at) : null,
        completed_at: r.completed_at ? String(r.completed_at) : null,
        idof_entry_id: r.idof_entry_id ? String(r.idof_entry_id) : null,
        last_nudged_at: r.last_nudged_at ? String(r.last_nudged_at) : null,
      } satisfies AugmentationQueueRow
    })
  }

  const sections = ALL_STATES.map((state) => ({
    taxonomy: TAXONOMY_BY_STATE[state],
    rows: mapRows(state),
    totalRows: resByState[state].count ?? 0,
    page: pageByState[state],
    perPage,
  }))

  // Edit axis of the section the bulk Approve action's server gate checks
  // (requireAdminSectionEdit('reports-admin')) — a view-only admin gets no
  // Select toggle for an action that would be denied per id.
  const canEdit = canEditSection(await getAdminAccess(), 'reports-admin')

  return (
    <div>
      <AugmentationQueueClient
        sections={sections}
        canEdit={canEdit}
        initialKind={kindFilter}
        initialDetachment={detachmentId}
        initialFrom={fromDate}
        initialTo={toDate}
        perPage={perPage}
      />
    </div>
  )
}
