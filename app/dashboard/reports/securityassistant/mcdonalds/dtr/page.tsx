import { createClient } from '@/lib/supabase/server'
import { getAuthUser } from '@/lib/auth'
import { redirect } from 'next/navigation'
import DtrPivotTable from '@/components/reports/dmc/DtrPivotTable'
import McDonaldsTabBar from '@/components/nav/McDonaldsTabBar'
import { loadDmcGuardPool, type DmcPoolGuard } from '@/lib/dmc/guard-pool'
import { dtrEntryHours } from '@/lib/dtr/hours'
import { viewerOwnEmployeeIds } from '@/lib/dtr/own-record'
import { loadDmcScope, dmcPeriodBatchIds, dmcTermFloor, narrowLoadedDmcScope, withCoverageRead } from '@/lib/dtr/dmc-scope'
import { loadViewerRoles } from '@/lib/export/scope-read'
import { selectAllInChunks, selectInChunks } from '@/lib/supabase/chunked-in'
import { halfMonthPeriodsThrough } from '@/lib/payroll/periods'
import { getRequestNow, getRequestTodayPHT } from '@/lib/datetime/request-now'
import type { IdofEntry } from '@/types/master-lists'
import type { DmcDayCell as DayCell, DmcGuardRow as GuardRow, DmcDetachmentBlock as DetachmentBlock } from '@/lib/dmc/cell-types'
import { loadDarContext } from '@/lib/dmc/dar-context'
import { narrowDarContextToCoverage } from '@/lib/dmc/dar-coverage-narrow'
import { buildDmcDayCell } from '@/lib/dmc/build-day-cell'
import { soundoffFetchWindow } from '@/lib/dmc/soundoffs-by-guard-date'
import { anchorGuardIds, loadLateClosingEnds, loadShownLateEnds, loadSoundoffAnchorRows } from '@/lib/dmc/load-soundoff-anchor-rows'
import { decorateDarBlocks, hasDarSessions, joinDarNotices } from '@/lib/dmc/decorate-dar-blocks'
import { darAmendableDates } from '@/lib/dar-scope'
import { requireSectionViewPage } from '@/lib/admin-rbac/require'
import { getAdminAccess } from '@/lib/admin-rbac/access'
import { canResolveDmcConflicts } from '@/lib/dmc/can-resolve-conflicts'
import { rosterEditableDetachmentIds } from '@/lib/dmc/roster-scope'
import { dtrGroupLabel } from '@/lib/store-groups/dtr-label'
import { eachDayPHT, validPeriodParams } from '@/lib/datetime/pht'
import { buildSoundoffSlots, slotSoundoffIds } from '@/lib/dmc/soundoff-slots'
import { storeShiftTimes } from '@/lib/dmc/store-duty-info'
import { loadSiteAndHomeStoreEntries, loadHomeStoreIds, groupPlacedByDetachment, withHomeStoreDayOffs } from '@/lib/dmc/home-store-dayoffs'

export const metadata = { title: "McDonald's DTR" }


export const revalidate = 30

export default async function DtrPage({
  searchParams,
}: {
  searchParams: Promise<{
    periodStart?: string
    periodEnd?: string
    sa?: string
    status?: string
    q?: string
  }>
}) {
  await requireSectionViewPage('reports-sa')
  const params = await searchParams
  const supabase = await createClient()
  const user = await getAuthUser()
  if (!user) redirect('/login')

  // Phase 1 — who the viewer is and which detachments they may see. The scope
  // rule (scoped SA / admin / supervisor, `sa=` narrowing) lives in
  // lib/dtr/dmc-scope.ts and is shared with the raw-entries CSV export route
  // next to this page, so the file always covers exactly the stores shown here.
  // loadViewerRoles / loadDmcScope THROW on a failed read (error boundary) — never
  // a silently wider scope.
  const roles = await loadViewerRoles(supabase, user.id)
  const today = getRequestTodayPHT()
  // The DTR is a period report: stores closed since still show for the periods they served, so the scope loads the closed ones that
  // ran on or after termFloor and is narrowed to the shown period once that is known (below).
  const termFloor = dmcTermFloor(params.periodStart, params.periodEnd, today)
  const loadedScope = await loadDmcScope(supabase, { userId: user.id, roles, clientName: 'McDonalds', saParam: params.sa, termFloor })

  // Source payroll periods from the DB (batch-scoped) with generic fallback. The period list and the default period come from the
  // ACTIVE stores' batches only: a closed store in another batch must not change what is offered or which period opens first.
  const periodBatchIds = dmcPeriodBatchIds(loadedScope.detachments)
  let payrollPeriods: { id: string; start_date: string; end_date: string }[] = []
  if (periodBatchIds.length) {
    // Started periods only: cut-offs are loaded a year ahead and must not use up the limit.
    const { data: ppData } = await (supabase as any)
      .from('payroll_periods')
      .select('id, start_date, end_date, batch_id')
      .in('batch_id', periodBatchIds)
      .lte('start_date', today)
      .order('start_date', { ascending: false })
      .limit(48)
    const seen = new Set<string>()
    for (const row of (ppData ?? []) as { id: string; start_date: string; end_date: string }[]) {
      const key = `${row.start_date}|${row.end_date}`
      if (seen.has(key)) continue
      seen.add(key)
      payrollPeriods.push({ id: row.id, start_date: row.start_date, end_date: row.end_date })
    }
  }
  if (payrollPeriods.length === 0) {
    payrollPeriods = halfMonthPeriodsThrough(getRequestTodayPHT(), 12)
  }

  const currentPeriod = payrollPeriods.find((p) => p.start_date <= today && p.end_date >= today) ?? payrollPeriods[0]
  const defaultStart = currentPeriod?.start_date ?? today
  const defaultEnd   = currentPeriod?.end_date ?? today
  // URL params: a malformed / reversed / over-wide pair falls back to the default period, as if absent.
  const validPeriod = validPeriodParams(params.periodStart ?? defaultStart, params.periodEnd ?? defaultEnd)
  const periodStart = validPeriod?.start ?? defaultStart
  const periodEnd   = validPeriod?.end   ?? defaultEnd

  // The scope for the shown period: closed stores that did not serve any day of it are dropped (a store that ran 1-14 Oct stays in
  // the 1-15 Oct DTR so payroll sees its hours; the grid mutes the days after its last day). A default period older than termFloor
  // (no payroll period spans today) reloads with the floor at the period start, so no closed store is missed.
  // Read-only coverage widening (withCoverageRead): a covered store shows for the days its window covers; every write gate below stays own-sites.
  const scope = await withCoverageRead(
    supabase, user.id,
    await narrowLoadedDmcScope(
      supabase,
      periodStart < termFloor
        ? await loadDmcScope(supabase, { userId: user.id, roles, clientName: 'McDonalds', saParam: params.sa, termFloor: periodStart })
        : loadedScope,
      periodStart, periodEnd,
    ),
    periodStart, periodEnd,
  )
  const {
    isAdminTier, canBrowseAllStores, allSAs, effectiveSaFilter,
    saDetachmentIds, visibleDetachments, visibleIds, detachments, groupSnapshot,
  } = scope
  // The period-lock check below spans every store shown (active and closed alike).
  const batchIds = Array.from(
    new Set(detachments.map((d) => d.batch_id).filter((x): x is string => !!x)),
  )

  const dates = eachDayPHT(periodStart, periodEnd)
  const payrollPeriodsForClient = payrollPeriods.map((p) => ({ id: p.id, start: p.start_date, end: p.end_date }))
  const saOptions = allSAs.map((s) => ({ id: s.employee_id, name: s.full_name }))

  // Permission context for the SoundoffCellCard, mirroring the server-side
  // write gates exactly: `requireSAScope().isAdmin` is the admin tier (isAdminRole),
  // and non-admin writes intersect with getAccessibleDetachmentIds. Passing
  // the broadened browse flag here (the old bug) rendered edit/delete buttons
  // on all 223 stores that the server then rejected on press.
  // Which of the visible detachments this viewer may edit the roster of (+ Add Guard / remove) —
  // from the same scope the roster actions enforce (one rule: rosterScope in lib/dmc/roster-scope.ts, which scopeError reads too). A
  // supervisor-only user may BROWSE every store but edit only their own; without this they got
  // roster buttons the server refuses on press.
  const rosterEditableIds = await rosterEditableDetachmentIds(supabase, user.id, roles, visibleIds)
  const viewer = {
    userId: user.id,
    isAdmin: isAdminTier,
    // From dmc-scope: a scoped SA's own stores, or the whole client for a head SA (the buttons the server will accept).
    saDetachmentIds,
    // The viewer's own employee ids: their own DTR cells get no write buttons (the server refuses them, #3259).
    ownEmployeeIds: await viewerOwnEmployeeIds(user.id, isAdminTier),
  }

  const emptyStats = { totalGuards: 0, totalConfirmed: 0, totalExtensions: 0, unconfirmedCount: 0, needsAttentionCount: 0, editedCount: 0 }

  const empty = (
    <div>
      <McDonaldsTabBar />
      <DtrPivotTable
        detachmentBlocks={[]}
        dates={dates}
        periodStart={periodStart}
        periodEnd={periodEnd}
        payrollPeriods={payrollPeriodsForClient}
        stats={emptyStats}
        confirmedDetachmentIds={[]}
        saOptions={saOptions}
        currentSaFilter={effectiveSaFilter}
        isAdmin={isAdminTier}
        showSaFilter={canBrowseAllStores}
        currentStatusFilter={params.status ?? ''}
        currentSearch={params.q ?? ''}
        revalidatePath="/dashboard/reports/securityassistant/mcdonalds/dtr"
        dmcPrintUrl="/dashboard/reports/securityassistant/mcdonalds/dtr/dmc"
        rawExportUrl="/dashboard/reports/securityassistant/mcdonalds/dtr/export"
        viewer={viewer}
        soundoffSurface="reports-sa"
        rosterEditableDetachmentIds={rosterEditableIds}
        canResolveConflicts={false}
        dtrCompliance
      />
    </div>
  )

  if (!visibleIds.length) return empty

  // Sound-offs are read wider than the period: a last-night End lands after the final second and its Start can
  // precede the first (lib/dmc/soundoffs-by-guard-date.ts). Cells outside the period are never looked up.
  const soundoffWindow = soundoffFetchWindow(periodStart, periodEnd)
  const allDetIds = detachments.map((d) => d.id)

  // DAR-owned sites: sources, conflicts, suggestions and the no-DAR-entry warning. Started now so it
  // runs alongside the Phase 2 reads; never throws (a failure comes back as darCtx.error).
  const darCtxPromise = loadDarContext({ detachmentIds: visibleIds, periodStart, periodEnd })

  // Phase 2 — every query that only needs visibleIds / period range / batchIds
  // fires together. Was 5 sequential awaits + 1 Promise.all (≈6 round-trips);
  // collapses to one round-trip's wall-clock.
  //
  // Every `visibleIds` read goes through `selectAllInChunks`: an admin viewing
  // this page WITHOUT an SA filter gets the whole client — 223 McDonald's
  // detachments, ~8KB of UUIDs — which is past the point where Vercel
  // truncates the query string and PostgREST quietly answers on a partial id
  // list. Same trap the DMC guard pool was fixed for in PR #778; these four
  // sibling reads on the same page were missed. Paging inside each chunk
  // handles the separate 1000-row cap.
  const [
    idofRows,
    dtrRead,
    homeStoreIds,
    soundoffsData,
    addedGuardsData,
    clientPool,
    { data: closedRows },
  ] = await Promise.all([
    selectAllInChunks<any>(visibleIds, (chunk) =>
      (supabase as any)
        .from('idof_entries')
        .select('*')
        .in('detachment_id', chunk)
        // Both post types: the per-date sum below nets permanent + temporary
        // (augmentation / temporary reduction) and clamps once, so the "over"
        // colouring judges against effective authorization (owner decision 2026-09-24).
        .in('post_type', ['permanent', 'temporary'])),
    // The site's own entries AND the no-post Day-Offs (detachment_id NULL, store = the guard's home store, shown read-only under the
    // site their home store belongs to, #2950) from ONE database function call = one snapshot, no chunking or paging, so an entry flipping
    // between the two forms or a store moving site cannot be missed or doubled (lib/dmc/home-store-dayoffs.ts).
    loadSiteAndHomeStoreEntries<DtrRow>(supabase, { visibleIds, periodStart, periodEnd }),
    // The stores that read admits Day-Offs by, for the "new sound-offs" pill (a new no-post Day-Off has no detachment, #3024).
    loadHomeStoreIds(supabase, visibleIds),
    // Page through ALL period sound-offs — PostgREST caps any single request
    // at 1000 rows, so the old .limit(10000) silently truncated a full
    // McDonald's payroll period and dropped cells from the DMC grid.
    // (the default `id` tiebreak gives offset paging a stable total order.)
    selectAllInChunks<SoundoffRow>(visibleIds, (chunk) =>
      (supabase as any)
        .from('guard_soundoffs')
        .select('id, guard_id, detachment_id, type, submitted_at')
        .in('detachment_id', chunk)
        .is('deleted_at', null)
        .gte('submitted_at', soundoffWindow.fromTs)
        .lte('submitted_at', soundoffWindow.toTs)),
    selectAllInChunks<any>(visibleIds, (chunk) =>
      (supabase as any)
        .from('dmc_added_guards')
        .select('id, detachment_id, guard_id, employees:employees!inner(id, full_name)')
        .in('detachment_id', chunk)
        .eq('period_start', periodStart)
        .eq('period_end', periodEnd)),
    // The "Add Guard to DMC" picker pool: on-duty guards across the client,
    // plus guards who were out for only part of this period (they rendered
    // real duty inside it). Chunking + paging live in the shared loader.
    loadDmcGuardPool(supabase, { detachmentIds: allDetIds, periodStart, periodEnd }),
    batchIds.length
      ? (supabase as any)
          .from('payroll_periods')
          .select('id')
          .in('batch_id', batchIds)
          .eq('status', 'closed')
          .lte('start_date', periodEnd)
          .gte('end_date', periodStart)
          .limit(1)
      : Promise.resolve({ data: [] as Array<{ id: string }> }),
  ])

  type IdofRow = {
    detachment_id: string
    request_type: 'increase' | 'decrease'
    start_date: string | null; end_date: string | null
  }

  const DS_DOW_KEYS = ['sun_ds_count', 'mon_ds_count', 'tue_ds_count', 'wed_ds_count', 'thu_ds_count', 'fri_ds_count', 'sat_ds_count'] as const
  const NS_DOW_KEYS = ['sun_ns_count', 'mon_ns_count', 'tue_ns_count', 'wed_ns_count', 'thu_ns_count', 'fri_ns_count', 'sat_ns_count'] as const
  const authByDet: Record<string, Record<string, { ds: number; ns: number }>> = {}
  for (const det of visibleDetachments) {
    authByDet[det.id] = {}
    for (const date of dates) {
      const dow = new Date(date + 'T12:00:00Z').getUTCDay()
      const dsKey = DS_DOW_KEYS[dow]
      const nsKey = NS_DOW_KEYS[dow]
      let ds = 0, ns = 0
      for (const r of (idofRows ?? []) as IdofRow[]) {
        if (r.detachment_id !== det.id) continue
        if (r.start_date && date < r.start_date) continue
        if (r.end_date && date > r.end_date) continue
        const sign = r.request_type === 'increase' ? 1 : -1
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        ds += sign * Number((r as any)[dsKey] ?? 0)
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        ns += sign * Number((r as any)[nsKey] ?? 0)
      }
      authByDet[det.id][date] = { ds: Math.max(0, ds), ns: Math.max(0, ns) }
    }
  }

  const periodLocked = ((closedRows ?? []) as Array<unknown>).length > 0

  type DtrRow = {
    id: string; guard_id: string; detachment_id: string; store_id: string | null; work_date: string
    hours_worked: number | null; hours_rendered: number | null
    is_extension: boolean; status: string; shift: string | null
    confirmed_at: string | null; confirmed_by: string | null
    manually_edited_at: string | null; manually_edited_by: string | null
    edit_reason_code: string | null; edit_reason_detail: string | null
    flag_type: string | null
    source: string | null; time_in: string | null; time_out: string | null; updated_at: string | null
    employees: { full_name: string; guard_code: string | null }
  }
  const entries: DtrRow[] = dtrRead.own

  // Only what slots a sound-off into its (guard, day) cell; the details load on click.
  type SoundoffRow = {
    id: string; guard_id: string; detachment_id: string
    type: 'start' | 'end' | 'day_off'; submitted_at: string
  }
  const soundoffs: SoundoffRow[] = (soundoffsData ?? []) as SoundoffRow[]

  // Phase 3 — names for the cells' edited-by / confirmed-by tooltips. The sound-off details
  // (prior audit, extension / undertime, actor names, reused-photo badge) are no longer read here:
  // the card loads them for the clicked cell (lib/dmc/soundoff-summary-action.ts).
  const actorIds = Array.from(new Set([
    ...entries.map((e) => e.manually_edited_by).filter((v): v is string => !!v),
    ...entries.map((e) => e.confirmed_by).filter((v): v is string => !!v),
  ]))
  const nameByUserId = new Map<string, string>()
  const actorRows = await selectInChunks<{ user_id: string; full_name: string | null }>(actorIds, (chunk) =>
    (supabase as any)
      .from('employees')
      .select('user_id, full_name')
      .in('user_id', chunk))
  for (const r of actorRows) {
    if (r.user_id) nameByUserId.set(r.user_id, r.full_name ?? '')
  }

  // Slot sound-offs by (guard, anchored work date, detachment) - the same shared helper for the McDonald's and Planet
  // Sports DTR grids and the supervisors-portal DMC. The work date (a night End sounded off next morning lands on the
  // shift's day) is resolved over the guards' sound-offs at ALL detachments (a Start / closing End may sit outside the
  // detachments shown); those extra rows only feed the date rule and are never rendered or sent to the client.
  const anchorRows = await loadSoundoffAnchorRows(anchorGuardIds(soundoffs, [...entries, ...dtrRead.placed.map((p) => p.entry)]), soundoffWindow)
  // A duty closed days late has its End past the window: it dates like the rest, and shows only if the viewer can read it here.
  const lateEnds = await loadLateClosingEnds(anchorRows, periodStart, periodEnd, getRequestNow())
  const shownLateEnds = await loadShownLateEnds(supabase, lateEnds, visibleIds)
  const soundoffSlots = buildSoundoffSlots([...soundoffs, ...shownLateEnds], [...anchorRows, ...lateEnds])

  // addedGuardsData + clientPoolData were pre-fetched in Phase 2.
  type AddedRow = { id: string; detachment_id: string; guard_id: string; employees: { id: string; full_name: string } | null }
  const addedByDet = new Map<string, Array<{ guardId: string; guardName: string; dmcAddedGuardId: string }>>()
  for (const row of (addedGuardsData ?? []) as AddedRow[]) {
    if (!addedByDet.has(row.detachment_id)) addedByDet.set(row.detachment_id, [])
    addedByDet.get(row.detachment_id)!.push({
      guardId: row.guard_id,
      guardName: row.employees?.full_name ?? '(unnamed)',
      dmcAddedGuardId: row.id,
    })
  }

  const clientGuardPool: DmcPoolGuard[] = clientPool

  // The own-detachment cells only: the DAR conflict check below must not see the read-only home-store Day-Offs.
  const guardsByDet = new Map<string, Map<string, Map<string, DtrRow>>>()
  const homeStoreByDet = groupPlacedByDetachment(dtrRead.placed)
  for (const entry of entries) {
    if (!guardsByDet.has(entry.detachment_id)) guardsByDet.set(entry.detachment_id, new Map())
    const byGuard = guardsByDet.get(entry.detachment_id)!
    if (!byGuard.has(entry.guard_id)) byGuard.set(entry.guard_id, new Map())
    byGuard.get(entry.guard_id)!.set(entry.work_date, entry)
  }

  // Build detachment -> primary SA name map (pick alphabetically first)
  const detPrimarySa = new Map<string, string>()
  for (const sa of allSAs) {
    for (const detId of sa.detachment_ids) {
      const existing = detPrimarySa.get(detId)
      if (!existing || sa.full_name < existing) detPrimarySa.set(detId, sa.full_name)
    }
  }
  const showSaGroups = canBrowseAllStores && !effectiveSaFilter

  // The DAR context is read with the service role (no RLS): a store reached through coverage alone keeps only its covered dates.
  const darCtx = narrowDarContextToCoverage(await darCtxPromise, scope.coverageOnly)
  // Store-name shift label ("DS 7AM-7PM · NS 7PM-7AM", only shifts with a post): read on the period's last day, clamped to today
  // (a period still running shows today's windows; a past one its own last day). lib/dmc/store-duty-info.ts.
  const shiftRefDate = periodEnd > today ? (today < periodStart ? periodStart : today) : periodEnd
  const idofsByDet = new Map<string, IdofEntry[]>()
  for (const r of (idofRows ?? []) as IdofEntry[]) {
    const list = idofsByDet.get(r.detachment_id)
    if (list) list.push(r)
    else idofsByDet.set(r.detachment_id, [r])
  }
  const detachmentBlocks: DetachmentBlock[] = []
  for (const det of visibleDetachments) {
    const byGuard = withHomeStoreDayOffs(guardsByDet.get(det.id), homeStoreByDet.get(det.id))
    const addedHere = addedByDet.get(det.id) ?? []
    // A DAR-owned store with sound-offs but no cells still needs its block (the "no DAR entry" warning hangs on it).
    if (byGuard.size === 0 && addedHere.length === 0 && !hasDarSessions(darCtx, det.id)) continue

    const addedIds = new Set(addedHere.map((g) => g.guardId))
    const guards: GuardRow[] = []
    for (const [guardId, byDate] of byGuard) {
      const firstEntry = [...byDate.values()][0]
      const guardName = firstEntry.employees.full_name
      const days: Record<string, DayCell> = {}
      let total = 0
      for (const date of dates) {
        const e = byDate.get(date)
        if (!e) { days[date] = null; continue }
        days[date] = buildDmcDayCell(e, slotSoundoffIds(soundoffSlots, guardId, date, det.id), nameByUserId)
        // Status is the authority on billable hours: a day-off / absent cell can
        // still carry a stale hours_worked. See lib/dtr/hours.ts.
        total += dtrEntryHours(e)
      }
      guards.push({
        guardId, guardName, days,
        totalHours: Math.round(total * 100) / 100,
        manuallyAdded: addedIds.has(guardId),
        dmcAddedGuardId: addedHere.find((a) => a.guardId === guardId)?.dmcAddedGuardId,
      })
    }
    // Guards added to the DMC that have no dtr_entries yet
    const existingGuardIds = new Set(guards.map((g) => g.guardId))
    for (const added of addedHere) {
      if (existingGuardIds.has(added.guardId)) continue
      const emptyDays: Record<string, DayCell> = {}
      for (const date of dates) emptyDays[date] = null
      guards.push({
        guardId: added.guardId,
        guardName: added.guardName,
        days: emptyDays,
        totalHours: 0,
        manuallyAdded: true,
        dmcAddedGuardId: added.dmcAddedGuardId,
      })
    }
    guards.sort((a, b) => a.guardName.localeCompare(b.guardName))
    const detTotal = guards.reduce((acc, g) => acc + g.totalHours, 0)
    detachmentBlocks.push({
      detachmentId: det.id,
      detachmentName: det.name,
      guards,
      totalHours: Math.round(detTotal * 100) / 100,
      authByDate: authByDet[det.id] ?? {},
      primarySa: showSaGroups ? (detPrimarySa.get(det.id) ?? 'Unassigned') : null,
      clientGuardPool,
      groupLabel: dtrGroupLabel(det.id, det.store_group, groupSnapshot),
      // A closed store's last day served: the grid mutes the days after it (nothing was owed there).
      closedAfter: det.status === 'terminated' ? det.end_date : null,
      shiftTimes: storeShiftTimes(det, idofsByDet.get(det.id) ?? [], shiftRefDate),
    })
  }

  if (showSaGroups) {
    detachmentBlocks.sort((a, b) => {
      const s = (a.primarySa ?? 'zzz').localeCompare(b.primarySa ?? 'zzz')
      return s !== 0 ? s : a.detachmentName.localeCompare(b.detachmentName)
    })
  }

  const amendable = await darAmendableDates(supabase, { detachmentIds: [...darCtx.ownedByDet.keys()], dates })
  const { darConflictCount } = decorateDarBlocks({
    blocks: detachmentBlocks, darCtx, amendable: amendable.byDetachment, entriesByDet: guardsByDet, dates, today,
  })
  const darNotice = joinDarNotices(darCtx.error, amendable.error)
  // Resolving a conflict can rewrite the DAR: an admin needs Manhour edit (resolveDarConflict gates on it).
  // A non-admin is admitted by per-date coverage, which `dar.canAmendDates` already carries.
  const canResolveConflicts = canResolveDmcConflicts(isAdminTier, isAdminTier ? await getAdminAccess() : null)

  const totalGuards         = new Set(entries.map((e) => e.guard_id)).size
  const totalConfirmed      = entries.filter((e) => e.confirmed_at).length
  const totalExtensions     = entries.filter((e) => e.is_extension).length
  const unconfirmedCount    = entries.filter((e) => !e.confirmed_at).length
  const needsAttentionCount = entries.filter((e) => e.flag_type && e.flag_type !== 'extension').length + darConflictCount
  const editedCount         = entries.filter((e) => e.manually_edited_at).length

  // periodLocked was computed from closedRows in Phase 2.

  return (
    <div>
      <McDonaldsTabBar />
      <DtrPivotTable
        detachmentBlocks={detachmentBlocks}
        dates={dates}
        periodStart={periodStart}
        periodEnd={periodEnd}
        payrollPeriods={payrollPeriodsForClient}
        stats={{ totalGuards, totalConfirmed, totalExtensions, unconfirmedCount, needsAttentionCount, editedCount }}
        confirmedDetachmentIds={visibleIds}
        realtimeDetachmentIds={visibleIds}
        realtimeHomeStoreIds={homeStoreIds}
        saOptions={saOptions}
        currentSaFilter={effectiveSaFilter}
        isAdmin={isAdminTier}
        showSaFilter={canBrowseAllStores}
        periodLocked={periodLocked}
        currentStatusFilter={params.status ?? ''}
        currentSearch={params.q ?? ''}
        revalidatePath="/dashboard/reports/securityassistant/mcdonalds/dtr"
        dmcPrintUrl="/dashboard/reports/securityassistant/mcdonalds/dtr/dmc"
        rawExportUrl="/dashboard/reports/securityassistant/mcdonalds/dtr/export"
        viewer={viewer}
        soundoffSurface="reports-sa"
        rosterEditableDetachmentIds={rosterEditableIds}
        canResolveConflicts={canResolveConflicts}
        darNotice={darNotice}
        dtrCompliance
      />
    </div>
  )
}
