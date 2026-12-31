import { cn } from '@/lib/utils'
import { WIDE_PAGE } from '@/lib/ui/page-width'
import { createClient } from '@/lib/supabase/server'
import { getAuthUser } from '@/lib/auth'
import GuardMovementTabBarLive from '@/components/nav/GuardMovementTabBarLive'
import { NewGuardsNewItemsBanner } from './NewGuardsNewItemsBanner'
import type { Row } from '../GuardMovementSection'
import NewGuardsTabContent from './NewGuardsTabContent'
import { canActOnAutoFiledResignation, getAdminAccess, canEditSection } from '@/lib/admin-rbac/access'
import GuardMovementFilterControls from '@/components/movements/GuardMovementFilterControls'
import { loadEmployeePii } from '@/lib/employees/pii-lookup'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import { ADMIN_TIER_ROLES } from '@/lib/roles'
import { selectAllInChunks, selectInChunks } from '@/lib/supabase/chunked-in'
import { loadStatusSince, statusSinceOrCreated } from '@/lib/movements/tracker-data'
import NewMovementButton from '../tracker/NewMovementButton'
import NewGuardsLoadFailed from './NewGuardsLoadFailed'
import { latestReportForStage } from './stage-report'
import { newerPendingForRecord } from '@/lib/movements/newer-pending-report'

export const metadata = { title: 'New Guards' }


export const dynamic = 'force-dynamic'

const NEW_GUARD_STATUSES = ['new_guard', 'for_interview', 'for_ojt'] as const

const REPORT_COLS = 'id, effective_date, expected_return, movement_type, review_status, notes, reviewer_notes, reviewer_id, reviewed_at, created_at, updated_at, edited_by, detachment_id, guard_id, submitted_by'

export default async function NewGuardsPage({
  searchParams,
}: {
  searchParams: Promise<{
    det?: string
    q?: string
  }>
}) {
  const { det, q = '' } = await searchParams
  const supabase = await createClient()
  const [user, access] = await Promise.all([
    getAuthUser(),
    getAdminAccess(),
  ])
  const isSuperAdmin = access?.isSuperAdmin ?? false
  const canEdit = canEditSection(access, 'deployment')

  // Every read below must succeed: a failed one renders the "couldn't load" state, never three empty stages or
  // "No record on file" rows (a failed read is not an all-clear).
  let employees: any[]
  let detachments: { id: string; name: string }[]
  let reportByGuard: Map<string, any>
  let pendingByGuard: Map<string, { id: string; review_status: string; movement_type: string; created_at: string }>
  let piiByGuard: Map<string, { contact_number?: string | null }>
  let statusSince: Map<string, string>
  try {
    // Primary query: employees in the onboarding pipeline. This is the source
    // of truth — even freshly-added employees with no acknowledged movement
    // report must appear here.
    let empQuery = (supabase as any)
      .from('employees')
      .select('id, full_name, guard_code, position, detachment_id, status, created_at, photo_url')
      .in('status', NEW_GUARD_STATUSES as readonly string[])
      .order('created_at', { ascending: false })
    if (det) empQuery = empQuery.eq('detachment_id', det)

    const [emps, detRes] = await Promise.all([
      empQuery,
      // Operational filter dropdown — exclude terminated detachments
      // per CLAUDE.md invariant #9.
      (supabase as any).from('detachments').select('id, name').neq('status', 'terminated').order('name'),
    ])
    // supabase-js can resolve a network failure as { data: null, error: null, status: 0 }: that is a failed read too.
    if (emps.error || emps.status === 0 || !emps.data) throw new Error('new guards read failed: employees')
    if (detRes.error || detRes.status === 0 || !detRes.data) throw new Error('new guards read failed: detachments')

    detachments = detRes.data as { id: string; name: string }[]
    employees = emps.data as any[]
    const guardIds: string[] = employees.map((e) => e.id)
    const empStatusById = new Map<string, string>(employees.map((e) => [e.id, e.status]))

    // Secondary: acknowledged or flagged onboarding reports (a row's report fields; a flagged one is still a record, as on Out Guards), the pii lookup and the "in this stage since"
    // date — independent reads, no reason to serialize them. Chunked (h12); a failed chunk throws.
    const [allReports, pii, since] = await Promise.all([
      selectAllInChunks<any>(guardIds, (chunk) => (supabase as any)
        .from('guard_movement_reports')
        .select(REPORT_COLS)
        .in('guard_id', chunk)
        .in('review_status', ['acknowledged', 'flagged'])
        .in('movement_type', NEW_GUARD_STATUSES as readonly string[])
        .order('reviewed_at', { ascending: false })),
      // Phone number for the pipeline rows — closed to `authenticated` by the
      // employees column grant. Gated by guard-movement/layout.tsx, which wraps
      // every page in this route.
      loadEmployeePii(guardIds, ['contact_number'], 'requireAdmin() in guard-movement/layout.tsx'),
      loadStatusSince(supabase, employees),
    ])
    piiByGuard = pii
    statusSince = since

    // Keep latest report per guard where the movement_type matches the guard's
    // current status (so the row reflects their current stage, not a stale one).
    reportByGuard = latestReportForStage(allReports, empStatusById)

    // A guard with no acknowledged report for the stage may still have one waiting for review: its row says so and links to it. A guard whose
    // shown record is a FLAGGED one is looked up too: a report filed after the flag may be waiting (the flagged record stays the row's record).
    const noAckIds = guardIds.filter((id) => !reportByGuard.has(id) || reportByGuard.get(id)?.review_status === 'flagged')
    const pendingReports = await selectAllInChunks<{ id: string; guard_id: string; review_status: string; movement_type: string; created_at: string }>(
      noAckIds,
      (chunk) => (supabase as any)
        .from('guard_movement_reports')
        .select('id, guard_id, review_status, movement_type, created_at')
        .in('review_status', ['pending', 'needs_review'])
        .in('movement_type', NEW_GUARD_STATUSES as readonly string[])
        .in('guard_id', chunk)
        .order('created_at', { ascending: false }),
    )
    pendingByGuard = latestReportForStage(pendingReports, empStatusById)
  } catch (e) {
    if ((e as { digest?: string } | null)?.digest?.startsWith('NEXT_')) throw e
    console.error('[new-guards] load failed', e)
    return (
      <div className={cn(WIDE_PAGE, 'py-6 space-y-5')}>
        <GuardMovementTabBarLive today={getRequestTodayPHT()} />
        <h1 className="text-xl md:text-2xl font-bold text-gray-900">New Guards</h1>
        <NewGuardsLoadFailed />
      </div>
    )
  }

  const detName = new Map<string, string>(detachments.map((d) => [d.id, d.name]))
  const empStatusById = new Map<string, string>(employees.map((e) => [e.id, e.status]))

  // Resolve display names + admin flags for submitter / reviewer / editor.
  const reportsList = [...reportByGuard.values()]
  const submitterAuthIds = Array.from(new Set([
    ...reportsList.map((r) => r.submitted_by),
    ...reportsList.map((r) => r.reviewer_id),
    ...reportsList.map((r) => r.edited_by),
  ].filter(Boolean) as string[]))

  const userIdToName = new Map<string, string>()
  if (submitterAuthIds.length) {
    const empsByUser = await selectInChunks<{ user_id: string | null; full_name: string | null }>(
      submitterAuthIds,
      (chunk) => (supabase as any).from('employees').select('user_id, full_name').in('user_id', chunk),
    )
    for (const e of empsByUser) {
      if (e.user_id && !userIdToName.has(e.user_id) && e.full_name) {
        userIdToName.set(e.user_id, e.full_name)
      }
    }
    const missing = submitterAuthIds.filter((id) => !userIdToName.has(id))
    if (missing.length) {
      const profs = await selectInChunks<{ id: string; first_name: string | null; last_name: string | null; full_name: string | null }>(
        missing,
        (chunk) => (supabase as any).from('profiles').select('id, first_name, last_name, full_name').in('id', chunk),
      )
      for (const p of profs) {
        const name = [p.first_name, p.last_name].filter(Boolean).join(' ').trim() || p.full_name || '(unnamed)'
        userIdToName.set(p.id, name)
      }
    }
  }

  const adminProfiles = await selectInChunks<{ id: string }>(
    submitterAuthIds,
    (chunk) => (supabase as any).from('profiles').select('id').overlaps('roles', [...ADMIN_TIER_ROLES]).in('id', chunk),
  )
  const adminUserIds = new Set<string>(adminProfiles.map((p) => p.id))

  // Build Row[] — one per employee. When a matching report exists, attach its
  // fields; otherwise fall back to employee data and leave report fields blank.
  const allRows: Row[] = employees.map((e) => {
    const r = reportByGuard.get(e.id)
    const detachmentId = e.detachment_id ?? r?.detachment_id ?? ''
    return {
      id:              r?.id ?? '',
      movement_type:   r?.movement_type ?? e.status,
      guard_id:        e.id,
      guard_name:      e.full_name ?? '(unnamed)',
      guard_code:      e.guard_code ?? '',
      guard_position:  e.position ?? '',
      guard_photo_url: e.photo_url ?? null,
      guard_contact_number: piiByGuard.get(e.id)?.contact_number ?? null,
      detachment_id:   detachmentId,
      pending_report:  r ? newerPendingForRecord(r, pendingByGuard.get(e.id)) : (pendingByGuard.get(e.id) ?? null),
      out_since:       statusSinceOrCreated(statusSince.get(e.id), e.created_at),
      detachment_name: detachmentId ? (detName.get(detachmentId) ?? '—') : '—',
      effective_date:  r?.effective_date ?? '',
      expected_return: r?.expected_return ?? null,
      notes:           r?.notes ?? null,
      reviewer_notes:  r?.reviewer_notes ?? null,
      review_status:   r?.review_status ?? 'acknowledged',
      created_at:      r?.created_at ?? e.created_at,
      supervisor_name: r?.submitted_by ? (userIdToName.get(r.submitted_by) ?? '—') : '—',
      reviewed_at:     r?.reviewed_at ?? null,
      reviewer_name:   r?.reviewer_id ? (userIdToName.get(r.reviewer_id) ?? null) : null,
      submitted_by_admin: r?.submitted_by ? adminUserIds.has(r.submitted_by) : false,
      reviewer_is_admin:  r?.reviewer_id  ? adminUserIds.has(r.reviewer_id)  : false,
      updated_at:         r?.updated_at ?? null,
      edited_by_name:     r?.edited_by ? (userIdToName.get(r.edited_by) ?? null) : null,
      edited_by_is_admin: r?.edited_by ? adminUserIds.has(r.edited_by) : false,
    }
  })

  const needle = q.trim().toLowerCase()
  const filtered = needle
    ? allRows.filter((r) =>
        r.guard_name.toLowerCase().includes(needle) ||
        r.guard_code.toLowerCase().includes(needle)
      )
    : allRows

  // Bucket by the employee's current status (stable truth). Column sorting now
  // happens client-side (useTrackerSort) against these already-loaded rows.
  const newGuardRows     = filtered.filter((r) => empStatusById.get(r.guard_id) === 'new_guard')
  const forInterviewRows = filtered.filter((r) => empStatusById.get(r.guard_id) === 'for_interview')
  const forOjtRows       = filtered.filter((r) => empStatusById.get(r.guard_id) === 'for_ojt')

  return (
    <div className={cn(WIDE_PAGE, 'py-6 space-y-5')}>
      <GuardMovementTabBarLive today={getRequestTodayPHT()} />
      <NewGuardsNewItemsBanner />
      <div>
        <h1 className="text-xl md:text-2xl font-bold text-gray-900">New Guards</h1>
        <p className="text-sm text-gray-500">Guards in the onboarding pipeline — each must pass through these stages before being assigned.</p>
      </div>

      {/* Filters — shared auto-applying search + type-ahead detachment picker
          (matches the Queue tab UX). */}
      <GuardMovementFilterControls
        showSearch
        searchPlaceholder="Search name or code…"
        showDetachment
        detLabel="Detachment"
        extraSlots={canEdit ? <NewMovementButton detachments={detachments} /> : undefined}
      />

      <NewGuardsTabContent
        newGuardRows={newGuardRows}
        forInterviewRows={forInterviewRows}
        forOjtRows={forOjtRows}
        detachments={detachments}
        isSuperAdmin={isSuperAdmin}
        canEdit={canEdit}
        canActOnAutoFiledResignation={canActOnAutoFiledResignation(access)}
        today={getRequestTodayPHT()}
      />
    </div>
  )
}
