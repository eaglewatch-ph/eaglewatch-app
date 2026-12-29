import { Suspense } from 'react'
import Link from 'next/link'
import { createClient } from '@/lib/supabase/server'
import { requireSaOrAdminPage } from '@/lib/auth'
import DraftResumePill from '@/components/forms/DraftResumePill'
import SoundoffDashboard, { type PairedRow, type SoundoffEntry } from '../SoundoffDashboard'
import { averageScore, inspectionInDutyWindow, visitAfterDutyEnd, type InspectionClient } from '@/lib/soundoff/inspection-links'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { cn } from '@/lib/utils'
import { WIDE_PAGE_NOPAD } from '@/lib/ui/page-width'
import SoundoffInspectionHeader from '@/components/nav/SoundoffInspectionHeader'
import { TAP_LG } from '@/lib/ui/tap-target'
import { getRequestNow, getRequestTodayPHT } from '@/lib/datetime/request-now'
import { parseSaIdParam } from '@/lib/soundoff/sa-id-param'
import { PERMANENT_OUT_STATUS_IN_LIST } from '@/lib/employee-statuses'
import { requireSectionViewPage } from '@/lib/admin-rbac/require'
import { MERGE_MAX_GAP_MINUTES } from '@/lib/soundoff/sa-duty-timeline'
import { getCurrentUserRoles } from '@/lib/settings/get-display-prefs'
import { ReasonsToFile } from '@/components/seven-day/ReasonsToFile'

export const metadata = { title: 'Sound-off & Inspection' }


export default async function SASoundoffPage({
  searchParams,
}: {
  searchParams: Promise<{ sa_id?: string | string[] }>
}) {
  await requireSectionViewPage('reports-sa')
  const access = await requireSaOrAdminPage()
  const { userId, isAdmin } = access
  const supabase = await createClient()
  const roles = (await getCurrentUserRoles()) as string[]

  // Active SAs for filter dropdown + missing-today computation
  const { data: saList } = await supabase
    .from('employees')
    .select('id, full_name, area')
    .eq('employee_type', 'sa' as never)
    .eq('status', 'on_duty' as never)
    .order('full_name')

  const allSAs = (saList ?? []) as { id: string; full_name: string | null; area: string | null }[]
  // Dropdown options: the on-duty SAs, plus (below) the linked SA when not on
  // duty. The stat tiles count `allSAs` (statSaOptions), never this list.
  const saOptions = [...allSAs] as { id: string; full_name: string | null; area?: string | null }[]

  // ?sa_id= (the "SAs DO Overdue" card) pre-selects one SA in the dashboard
  // filter. The card lists every non-separated SA, but the dropdown above is
  // on-duty only, so an SA who is not on duty is looked up and appended —
  // otherwise the link would silently show everyone. Unknown or malformed ids
  // are ignored; permanently separated SAs are never looked up. The queries
  // below are NOT narrowed by SA: the stat cards are global (and count allSAs,
  // not the augmented dropdown) and the dashboard filters client-side.
  const requestedSaId = parseSaIdParam((await searchParams).sa_id)
  let initialSaId: string | undefined
  if (requestedSaId) {
    if (saOptions.some((sa) => sa.id === requestedSaId)) {
      initialSaId = requestedSaId
    } else {
      const { data: requested } = await supabase
        .from('employees')
        .select('id, full_name, area')
        .eq('id', requestedSaId)
        .eq('employee_type', 'sa' as never)
        .not('status', 'in', PERMANENT_OUT_STATUS_IN_LIST)
        .maybeSingle()
      if (requested) {
        saOptions.push(requested as { id: string; full_name: string | null; area: string | null })
        initialSaId = requestedSaId
      }
    }
  }

  // Fetch all Start of Duty entries (client-side filtering handles pagination)
  const startRes = await supabase
    .from('sa_soundoffs')
    .select('*, submitted_by, sa:employees!sa_id(full_name, area)')
    .eq('type', 'start')
    .is('deleted_at', null)
    .order('submitted_at', { ascending: false })
    .limit(500)

  const starts = (startRes.data ?? []) as unknown as SoundoffEntry[]

  // Pair each Start with its corresponding End by walking each SA's timeline
  let paired: PairedRow[] = []
  // Ends in the window that close no duty. The dashboard never shows them, but a
  // bulk delete can hand one to a Start, so its warning needs them (see
  // bulkDeleteWarnings).
  let unpairedEnds: { id: string; sa_id: string; submitted_at: string }[] = []
  if (starts.length > 0) {
    const saIds = [...new Set(starts.map((s) => s.sa_id))]
    const oldest = starts[starts.length - 1].submitted_at

    // Page past PostgREST's 1000-row cap. This timeline runs from the oldest of
    // the last 500 starts to now; for SAs with deep history it exceeds 1000 rows,
    // and because it's ordered oldest-first an unpaginated fetch silently DROPS
    // the newest rows — so a freshly-filed End never reaches the pairing step and
    // the duty shows "No end submitted" forever (no amount of refreshing helps).
    // fetchAllRows pages through every match in order.
    const allEntries = await fetchAllRows<SoundoffEntry & { type: string }>(() =>
      supabase
        .from('sa_soundoffs')
        .select('id, sa_id, type, status, latitude, longitude, photo_url, submitted_at, submitted_by, sa:employees!sa_id(full_name, area)')
        .in('sa_id', saIds)
        .gte('submitted_at', oldest)
        .is('deleted_at', null)
        .order('submitted_at', { ascending: true }),
    )

    // Group by sa_id in chronological order
    const bySa = new Map<string, (SoundoffEntry & { type: string })[]>()
    for (const e of allEntries) {
      if (!bySa.has(e.sa_id)) bySa.set(e.sa_id, [])
      bySa.get(e.sa_id)!.push(e)
    }

    // For each start, walk the SA's timeline to find matched end + next start
    paired = starts.map((start) => {
      const timeline = bySa.get(start.sa_id) ?? []
      const idx = timeline.findIndex((e) => e.id === start.id)

      const prevEntry = idx > 0 ? timeline[idx - 1] : null
      const missingPriorEnd = prevEntry?.type === 'start'
      // Started again soon after the previous End — the split-duty shape an
      // admin can merge back (2026-10-07). Minutes, or null when not a restart.
      const gapMs = prevEntry?.type === 'end'
        ? new Date(start.submitted_at).getTime() - new Date(prevEntry.submitted_at).getTime()
        : NaN
      const restartGapMinutes = gapMs >= 0 && gapMs <= MERGE_MAX_GAP_MINUTES * 60_000 ? Math.floor(gapMs / 60_000) : null

      let matchedEnd: SoundoffEntry | null = null
      for (let i = idx + 1; i < timeline.length; i++) {
        const next = timeline[i]
        if (next.type === 'start') break
        if (next.type === 'end') { matchedEnd = next; break }
      }

      let nextStartTime: string | null = null
      for (let i = idx + 1; i < timeline.length; i++) {
        if (timeline[i].type === 'start') {
          nextStartTime = timeline[i].submitted_at
          break
        }
      }

      return { start, end: matchedEnd, missingPriorEnd, restartGapMinutes, nextStartTime, inspectionCount: 0, inspectionsByStore: [], inspectionAvgScore: null }
    })

    const matchedEndIds = new Set(paired.map((r) => r.end?.id).filter(Boolean))
    unpairedEnds = allEntries
      .filter((e) => e.type === 'end' && !matchedEndIds.has(e.id))
      .map((e) => ({ id: e.id, sa_id: e.sa_id, submitted_at: e.submitted_at }))

    // Fetch inspection counts per duty period (a report sits under the duty its VISIT started in; a legacy row with no visit
    // date sits under the duty it was filed in), plus the detachment
    // inspected on each report so the dashboard can break down "X reports"
    // into per-detachment buckets. NOTE: sa_inspections_sp.store_id is
    // historically named but actually references `detachments` (see
    // sa_inspections_sp_store_id_fkey on detachments). The original
    // sa_inspections_sp_store_id_fkey → stores was repointed in a later
    // migration, so an embed must target `detachments(name)` to resolve.
    // Inspections live in two per-client tables (McDo + Planet Sports);
    // fetch both in parallel and concat.
    type RawInsp = {
      id: string
      sa_id: string
      submitted_at: string
      /** Generated: visit start (PHT) for a dated row, else submitted_at. */
      inspected_at: string | null
      /** Null for a legacy report filed without a visit date (placed by filing time). */
      visit_date: string | null
      store_id: string | null
      overall_score: number | null
      detachment: { name: string | null } | null
    }
    // Same 1000-row trap as the timeline above: an unpaginated, oldest-first
    // fetch would drop the newest inspections (under-counting recent duties /
    // showing a false "No inspections"). Page through both per-client tables.
    const [mcdoInspectionsRaw, psInspectionsRaw] = await Promise.all([
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      fetchAllRows<RawInsp>(() => (supabase as any)
        .from('sa_inspections_sp')
        .select('id, sa_id, submitted_at, inspected_at, visit_date, store_id, overall_score, detachment:detachments(name)')
        .in('sa_id', saIds)
        .gte('inspected_at', oldest)
        .is('deleted_at', null)
        // Dated visits can tie at the minute; fetchAllRows appends the id tiebreak that keeps range paging stable.
        .order('inspected_at', { ascending: true })),
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      fetchAllRows<RawInsp>(() => (supabase as any)
        .from('sa_inspections_planet_sports_sp')
        .select('id, sa_id, submitted_at, inspected_at, visit_date, store_id, overall_score, detachment:detachments(name)')
        .in('sa_id', saIds)
        .gte('inspected_at', oldest)
        .is('deleted_at', null)
        // Dated visits can tie at the minute; fetchAllRows appends the id tiebreak that keeps range paging stable.
        .order('inspected_at', { ascending: true })),
    ])
    // Tag each inspection with its client by which table it came from — this
    // is what lets the dashboard route a Planet Sports store to the PS report
    // (not the McDo list) and decide the "View all" link.
    const inspections: Array<RawInsp & { client: InspectionClient }> = [
      ...((mcdoInspectionsRaw ?? []) as RawInsp[]).map((i) => ({ ...i, client: 'mcdo' as const })),
      ...((psInspectionsRaw ?? []) as RawInsp[]).map((i) => ({ ...i, client: 'planet_sports' as const })),
    ]

    paired = paired.map((row) => {
      if (!row.start) return row
      const matched = inspections.filter(
        (insp) =>
          insp.sa_id === row.start!.sa_id &&
          inspectionInDutyWindow(insp, row.start!.submitted_at, row.nextStartTime)
      )
      // Group by (store, client). Keying on the client too means a store
      // mis-filed under the wrong client's inspection table never merges into
      // the other client's bucket (which would mis-route its link), and the
      // unassigned bucket stays split per client — so a duty whose unassigned
      // reports span both clients yields two buckets and "View all" correctly
      // resolves to null.
      const byStore = new Map<string, {
        name: string
        storeId: string | null
        client: InspectionClient
        ids: string[]
        scores: (number | null)[]
        visitedAfterEnd: number
      }>()
      for (const insp of matched) {
        const afterEnd = visitAfterDutyEnd(insp, row.end?.submitted_at ?? null) ? 1 : 0
        const key = `${insp.store_id ?? '__unassigned__'}:${insp.client}`
        const existing = byStore.get(key)
        if (existing) {
          existing.ids.push(insp.id)
          existing.scores.push(insp.overall_score)
          existing.visitedAfterEnd += afterEnd
        } else {
          byStore.set(key, {
            name: insp.detachment?.name ?? '— Unassigned',
            storeId: insp.store_id ?? null,
            client: insp.client,
            ids: [insp.id],
            scores: [insp.overall_score],
            visitedAfterEnd: afterEnd,
          })
        }
      }
      const inspectionsByStore = [...byStore.values()]
        .map((b) => ({
          name: b.name,
          count: b.ids.length,
          storeId: b.storeId,
          client: b.client,
          // exactly one report for the store → link straight to its detail page
          singleInspectionId: b.ids.length === 1 ? b.ids[0] : null,
          // per-store mean of overall_score, ignoring unscored reports
          avgScore: averageScore(b.scores),
          // dated visits that started after this duty's End (hint only; placement is unchanged)
          visitedAfterEnd: b.visitedAfterEnd,
        }))
        .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name))
      // Duty-level average = mean of ALL reports' scores (not the per-store
      // means), so a store with many reports is weighted by its report count.
      const inspectionAvgScore = averageScore(matched.map((m) => m.overall_score))
      return { ...row, inspectionCount: matched.length, inspectionsByStore, inspectionAvgScore }
    })
  }

  // Day-off: fetch all, deduplicate by SA keeping most recent
  const dayRes = await supabase
    .from('sa_soundoffs')
    .select('id, sa_id, submitted_at, submitted_by, sa:employees!sa_id(full_name, area)')
    .eq('status', 'day_off')
    .is('deleted_at', null)
    .order('submitted_at', { ascending: false })
    .limit(500)

  const allDayRows = (dayRes.data ?? []) as unknown as SoundoffEntry[]
  const seenSaIds = new Set<string>()
  const dayRows = allDayRows.filter((r) => {
    if (seenSaIds.has(r.sa_id)) return false
    seenSaIds.add(r.sa_id)
    return true
  })

  // Missing sound-off: SAs with no submission in the last 24 hours.
  // Using a rolling window (not calendar midnight) so night-shift SAs who
  // started before midnight are not incorrectly flagged as missing.
  const since24h = new Date(getRequestNow() - 24 * 60 * 60 * 1000).toISOString()
  const { data: todayEntries } = await supabase
    .from('sa_soundoffs')
    .select('sa_id')
    .gte('submitted_at', since24h)
    .is('deleted_at', null)

  const todaySaIds = new Set((todayEntries ?? []).map((e: { sa_id: string }) => e.sa_id))
  const missingSAs = allSAs.filter(sa => !todaySaIds.has(sa.id))

  return (
    <div className={WIDE_PAGE_NOPAD}>
      <SoundoffInspectionHeader />
      <div className="p-4 sm:p-6 space-y-6">
        <Suspense fallback={null}>
          <ReasonsToFile roles={roles} />
        </Suspense>

        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <h2 className="text-lg font-semibold text-gray-900">Sound-off</h2>
            <p className="text-sm text-gray-500 mt-0.5">All sound-off submissions by security assistants.</p>
          </div>
          <Link
            href="/dashboard/reports/securityassistant/soundoff/new"
            className={cn('flex-shrink-0 inline-flex items-center bg-blue-600 hover:bg-blue-700 text-white text-sm font-medium px-4 py-2 rounded-lg transition-colors whitespace-nowrap', TAP_LG)}
          >
            + New
          </Link>
        </div>

        <DraftResumePill formId="sa-soundoff" userId={userId} resumeHref="/dashboard/reports/securityassistant/soundoff/new" />

        <SoundoffDashboard
          // A new ?sa_id= must remount the dashboard: Next keeps client state across
          // search-param-only navigations, so the useState seed would never re-run.
          key={initialSaId ?? ''}
          initialSaId={initialSaId}
          pairedRows={paired}
          unpairedEnds={unpairedEnds}
          dayRows={dayRows}
          saOptions={saOptions}
          statSaOptions={allSAs}
          missingSAs={missingSAs}
          isAdmin={isAdmin}
          currentUserId={userId}
          today={getRequestTodayPHT()}
          nowMs={getRequestNow()}
        />
      </div>
    </div>
  )
}
