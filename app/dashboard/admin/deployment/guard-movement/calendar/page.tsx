/* eslint-disable @typescript-eslint/no-explicit-any */
// app/dashboard/admin/deployment/guard-movement/calendar/page.tsx
//
// Server component for the Guard Movement Calendar (revamp 2026-07-10).
// Fetches every non-cancelled movement touching the URL-driven period —
// including multi-day movements that STARTED before the window but are still
// running inside it — hydrates full Row objects (records-page pattern) so the
// day panel can reuse MovementViewSheet, and hands off to CalendarPageClient.
//
// URL contract: ?start=&end=  (period, server-driven refetch)
//               ?guard=&det=&types=&q=  (client-side filters, read here only
//               to seed the pickers' initial labels / search box)

import { cn } from '@/lib/utils'
import { WIDE_PAGE } from '@/lib/ui/page-width'
import { createClient } from '@/lib/supabase/server'
import { requireAdmin } from '@/lib/auth'
import { getAdminAccess, canEditSection, canActOnAutoFiledResignation } from '@/lib/admin-rbac/access'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { selectInChunks } from '@/lib/supabase/chunked-in'
import { loadEmployeePii } from '@/lib/employees/pii-lookup'
import { resolveUserNames } from '@/lib/movements/resolve-user-names'
import GuardMovementTabBarLive from '@/components/nav/GuardMovementTabBarLive'
import { addDaysISO, listDays } from '@/lib/movements/calendar'
import type { Row } from '@/lib/movements/types'
import CalendarPageClient from './CalendarPageClient'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import { ADMIN_TIER_ROLES } from '@/lib/roles'

export const metadata = { title: 'Guard Movement · Calendar' }


export const dynamic = 'force-dynamic'

type SearchParams = {
  start?: string
  end?: string
  guard?: string
  det?: string
  types?: string
  q?: string
}

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/

type RawRow = {
  id: string
  movement_type: string
  review_status: string
  guard_id: string
  detachment_id: string | null
  effective_date: string
  expected_return: string | null
  notes: string | null
  reviewer_notes: string | null
  reviewer_id: string | null
  reviewed_at: string | null
  created_at: string
  updated_at: string | null
  edited_by: string | null
  submitted_by: string | null
  duplicate_of: string | null
  guard_full_name: string | null
  detachment_name: string | null
}

export default async function GuardMovementCalendarPage({
  searchParams,
}: {
  searchParams: Promise<SearchParams>
}) {
  await requireAdmin()
  // Classification axis for the day panel's MovementViewSheet — computed once
  // here, never re-derived below. getAdminAccess() is React-cache()'d, so this
  // shares the sidebar's lookup.
  const access = await getAdminAccess()
  const canEdit = canEditSection(access, 'deployment')
  const canActOnAuto = canActOnAutoFiledResignation(access)
  const sp = await searchParams
  const todayIso = getRequestTodayPHT()

  // Default period: last 14 days ending today (14d preset math — start is
  // today minus 14 so PeriodFilterChips highlights the 14d chip).
  let end = ISO_DATE_RE.test(sp.end ?? '') ? (sp.end as string) : todayIso
  let start = ISO_DATE_RE.test(sp.start ?? '') ? (sp.start as string) : addDaysISO(end, -14)
  if (start > end) [start, end] = [end, start]
  const days = listDays(start, end)          // hard-capped at 400 columns
  end = days[days.length - 1] ?? end         // keep end in sync if the cap bit

  const supabase = await createClient()

  // Every non-cancelled movement TOUCHING the window: started inside it, OR
  // started before it but still running into it (expected_return >= start).
  // fetchAllRows pages past the 1000-row PostgREST cap.
  const raw = await fetchAllRows<RawRow>(() => (supabase as any)
    .from('v_guard_movement_queue')
    .select('id, movement_type, review_status, guard_id, detachment_id, effective_date, expected_return, notes, reviewer_notes, reviewer_id, reviewed_at, created_at, updated_at, edited_by, submitted_by, duplicate_of, guard_full_name, detachment_name')
    .lte('effective_date', end)
    .or(`effective_date.gte.${start},expected_return.gte.${start}`)
    .neq('review_status', 'cancelled')
    .order('id'))

  // ── Hydrate full Row objects (records/page.tsx pattern, chunked because a
  //    whole period's guard list can exceed the 100-UUID .in() URL limit) ──
  const guardIds = Array.from(new Set(raw.map((r) => r.guard_id).filter(Boolean)))
  const actorIds = Array.from(new Set(
    raw.flatMap((r) => [r.submitted_by, r.reviewer_id, r.edited_by]).filter(Boolean) as string[],
  ))

  const [emps, userIdToName, adminProfilesRes, guardSelRes, detSelRes, piiByGuard] = await Promise.all([
    selectInChunks<{ id: string; guard_code: string | null; position: string | null; photo_url: string | null }>(
      guardIds,
      (chunk) => (supabase as any)
        .from('employees')
        .select('id, guard_code, position, photo_url')
        .in('id', chunk),
    ),
    // Actor display names (submitter / reviewer / editor) — shared tested
    // helper does the employees-by-user_id → profiles-fallback two-step,
    // chunk-safe, and its fallback round overlaps the sibling fetches here.
    resolveUserNames(supabase, actorIds),
    (supabase as any).from('profiles').select('id').overlaps('roles', [...ADMIN_TIER_ROLES]),
    sp.guard
      ? (supabase as any).from('employees').select('id, full_name').eq('id', sp.guard).maybeSingle()
      : Promise.resolve({ data: null }),
    sp.det
      ? (supabase as any).from('detachments').select('id, name').eq('id', sp.det).maybeSingle()
      : Promise.resolve({ data: null }),
    // Phone number for the day panel's Row objects — closed to `authenticated`
    // by the employees column grant. This page has its own requireAdmin() call
    // above (redundant with the layout, but it's the closer gate to cite).
    loadEmployeePii(guardIds, ['contact_number'], 'requireAdmin() in guard-movement/calendar/page.tsx'),
  ])

  const adminUserIds = new Set<string>(
    (((adminProfilesRes?.data ?? []) as Array<{ id: string }>)).map((p) => p.id),
  )
  const empById = new Map(emps.map((e) => [e.id, e]))

  const rows: Row[] = raw.map((r) => {
    const emp = empById.get(r.guard_id)
    return {
      id: r.id,
      movement_type: r.movement_type,
      guard_id: r.guard_id,
      guard_name: r.guard_full_name ?? '—',
      guard_code: emp?.guard_code ?? '',
      guard_position: emp?.position ?? '',
      guard_photo_url: emp?.photo_url ?? null,
      guard_contact_number: piiByGuard.get(r.guard_id)?.contact_number ?? null,
      detachment_id: r.detachment_id ?? '',
      detachment_name: r.detachment_name ?? '—',
      effective_date: r.effective_date,
      expected_return: r.expected_return ?? null,
      notes: r.notes ?? null,
      reviewer_notes: r.reviewer_notes ?? null,
      review_status: r.review_status,
      created_at: r.created_at,
      submitted_by: r.submitted_by,
      supervisor_name: r.submitted_by ? (userIdToName.get(r.submitted_by) ?? '—') : '—',
      reviewed_at: r.reviewed_at ?? null,
      reviewer_name: r.reviewer_id ? (userIdToName.get(r.reviewer_id) ?? null) : null,
      submitted_by_admin: r.submitted_by ? adminUserIds.has(r.submitted_by) : false,
      reviewer_is_admin: r.reviewer_id ? adminUserIds.has(r.reviewer_id) : false,
      updated_at: r.updated_at ?? null,
      edited_by_name: r.edited_by ? (userIdToName.get(r.edited_by) ?? null) : null,
      edited_by_is_admin: r.edited_by ? adminUserIds.has(r.edited_by) : false,
      duplicate_of: r.duplicate_of ?? null,
    }
  })

  return (
    <div className={cn(WIDE_PAGE, 'py-6 space-y-3')}>
      <GuardMovementTabBarLive today={todayIso} />
      <h1 className="text-xl md:text-2xl font-semibold text-gray-900">Guard Movement · Calendar</h1>
      <CalendarPageClient
        // The client seeds its filter state from the initial* props on mount
        // and thereafter mirrors state → URL shallowly (history.replaceState,
        // no server nav). External URL mutations — the filter-chip strip's
        // clear / clear-all / restore, all router.replace server navs — land
        // here as fresh props that a mounted client would ignore, so key by
        // the filter params to remount it with the new state (same keyed
        // remount pattern the client itself uses for its pickers). Shallow
        // in-page changes never re-render this Server Component, so typing /
        // toggling inside the calendar never remounts.
        key={`${start}|${end}|${sp.guard ?? ''}|${sp.det ?? ''}|${sp.types ?? ''}|${sp.q ?? ''}`}
        rows={rows}
        days={days}
        todayIso={todayIso}
        start={start}
        end={end}
        initialGuardId={sp.guard ?? ''}
        initialGuardLabel={guardSelRes?.data?.full_name ?? ''}
        initialDetId={sp.det ?? ''}
        initialDetLabel={detSelRes?.data?.name ?? ''}
        initialTypesParam={sp.types}
        initialSearch={sp.q ?? ''}
        canEdit={canEdit}
        canActOnAutoFiledResignation={canActOnAuto}
      />
    </div>
  )
}
