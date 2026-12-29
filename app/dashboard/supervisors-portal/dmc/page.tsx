import { Suspense } from 'react'
import { requireSupervisorOrAdminPage } from '@/lib/auth'
import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import DtrPivotTable from '@/components/reports/dmc/DtrPivotTable'
import { Skeleton } from '@/components/ui/skeleton'
import { StatusChip } from '@/components/ui/status-chip'
import { loadDmcGuardPool, type DmcPoolGuard } from '@/lib/dmc/guard-pool'
import { dtrEntryHours } from '@/lib/dtr/hours'
import { viewerOwnEmployeeIds } from '@/lib/dtr/own-record'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { selectInChunks } from '@/lib/supabase/chunked-in'
import EmptyState from '@/components/supervisors-portal/EmptyState'
import { halfMonthPeriodsThrough } from '@/lib/payroll/periods'
import { getRequestNow, getRequestTodayPHT } from '@/lib/datetime/request-now'
import { shiftFinished } from '@/lib/deviations/shift-hours'
import {
  authorizedGdsForDateWithTemp, countLedgerForStore, idofCoversStore, sumDs, sumNs,
} from '@/app/dashboard/admin/master-lists/stores/duty-utils'
import type { IdofEntry } from '@/types/master-lists'
import type { DmcDayCell as DayCell, DmcGuardRow as GuardRow, DmcDetachmentBlock } from '@/lib/dmc/cell-types'
import { loadDarContext } from '@/lib/dmc/dar-context'
import { buildDmcDayCell } from '@/lib/dmc/build-day-cell'
import { soundoffFetchWindow } from '@/lib/dmc/soundoffs-by-guard-date'
import { loadSoundoffAnchorRows } from '@/lib/dmc/load-soundoff-anchor-rows'
import { decorateDarBlocks, joinDarNotices } from '@/lib/dmc/decorate-dar-blocks'
import { darAmendableDates } from '@/lib/dar-scope'
import { getAdminAccess } from '@/lib/admin-rbac/access'
import { canResolveDmcConflicts } from '@/lib/dmc/can-resolve-conflicts'
import { eachDayPHT, validPeriodParams } from '@/lib/datetime/pht'
import { buildSoundoffSlots, slotSoundoffIds } from '@/lib/dmc/soundoff-slots'
import { loadBlankDayFacts, loadRosteredGuards } from '@/lib/dmc/load-supervisor-view'
import { blankDays } from '@/lib/dmc/supervisor-view'

export const metadata = { title: 'DMC' }


export const dynamic = 'force-dynamic'

type SP = {
  det?: string
  sup?: string
  view?: string
  client?: string
  periodStart?: string
  periodEnd?: string
  status?: string
  q?: string
}

export default async function SupervisorDmcPage({
  searchParams,
}: {
  searchParams: Promise<SP>
}) {
  const params = await searchParams
  const access = await requireSupervisorOrAdminPage()
  const detId = params.det ?? null
  const supId = (access.isAdmin ? params.sup : null) ?? null
  const viewingAsOfficerId = access.isAdmin && params.view && params.view !== 'supervisor' ? params.view : null

  let targetDetIds: string[]
  if (detId) {
    if (!access.detachmentIds.includes(detId)) {
      return <EmptyState title="Access denied" body="You don't have access to this detachment." />
    }
    targetDetIds = [detId]
  } else if (supId) {
    const supEntry = access.supervisors?.find((s) => s.id === supId)
    targetDetIds = (supEntry?.detachmentIds ?? []).filter((id) => access.detachmentIds.includes(id))
    if (!targetDetIds.length) {
      return <EmptyState title="No detachments found" body="This supervisor has no assigned detachments." />
    }
  } else if (viewingAsOfficerId) {
    const officer = access.supervisors?.find((s) => s.id === viewingAsOfficerId)
    let ofDets = (officer?.detachmentIds ?? []).filter((id) => access.detachmentIds.includes(id))
    if (params.client) {
      const clientSet = new Set(access.detachments.filter((d) => d.clientId === params.client).map((d) => d.id))
      ofDets = ofDets.filter((id) => clientSet.has(id))
    }
    if (!ofDets.length) {
      return <EmptyState title="No detachments found" body="This officer has no detachments under the selected client." />
    }
    targetDetIds = ofDets
  } else if (!access.isAdmin && access.isSupervisor && access.detachmentIds.length > 0) {
    targetDetIds = access.detachmentIds
  } else {
    return (
      <EmptyState
        title="Pick a detachment"
        body={access.isAdmin
          ? 'Choose a supervisor or detachment from the header to view the manpower chart.'
          : 'Choose one of your assigned detachments from the header to view its manpower chart.'}
      />
    )
  }

  return (
    <Suspense fallback={<DmcSkeleton />}>
      <DmcContent
        targetDetIds={targetDetIds}
        params={params}
        isAdmin={access.isAdmin}
        viewerUserId={access.userId}
        viewerSaDetachmentIds={access.isAdmin ? [] : access.detachmentIds}
        accessDetachmentIds={access.detachmentIds}
      />
    </Suspense>
  )
}

async function DmcContent({
  targetDetIds, params, isAdmin, viewerUserId, viewerSaDetachmentIds, accessDetachmentIds,
}: {
  targetDetIds: string[]
  params: SP
  isAdmin: boolean
  viewerUserId: string
  viewerSaDetachmentIds: string[]
  accessDetachmentIds: string[]
}) {
  const supabase = await createClient()

  const { data: detRows } = await (supabase as any)
    .from('detachments')
    .select('id, name, batch_id, client_id, status, start_date, ds_count, ns_count, duty_ds_start, duty_ds_end, duty_ns_start, duty_ns_end')
    .in('id', targetDetIds) as {
      data: {
        id: string; name: string; batch_id: string | null; client_id: string | null
        status: string; start_date: string | null; ds_count: number | null; ns_count: number | null
        duty_ds_start: string | null; duty_ds_end: string | null; duty_ns_start: string | null; duty_ns_end: string | null
      }[] | null
    }

  const detMap = new Map((detRows ?? []).map((d) => [d.id, d]))

  const batchIds = [...new Set((detRows ?? []).map((d) => d.batch_id).filter((x): x is string => !!x))]
  let payrollPeriods: { id: string; start_date: string; end_date: string }[] = []
  if (batchIds.length) {
    const { data: ppData } = await (supabase as any)
      .from('payroll_periods')
      .select('id, start_date, end_date')
      .in('batch_id', batchIds)
      .order('start_date', { ascending: false })
      .limit(48)
    const seen = new Set<string>()
    for (const row of (ppData ?? []) as { id: string; start_date: string; end_date: string }[]) {
      const key = `${row.start_date}|${row.end_date}`
      if (seen.has(key)) continue
      seen.add(key)
      payrollPeriods.push(row)
    }
  }
  if (payrollPeriods.length === 0) payrollPeriods = halfMonthPeriodsThrough(getRequestTodayPHT(), 12)

  const today = getRequestTodayPHT()
  const currentPeriod = payrollPeriods.find((p) => p.start_date <= today && p.end_date >= today) ?? payrollPeriods[0]
  const defaultStart = currentPeriod?.start_date ?? today
  const defaultEnd   = currentPeriod?.end_date ?? today
  // URL params: a malformed / reversed / over-wide pair falls back to the default period, as if absent.
  const validPeriod = validPeriodParams(params.periodStart ?? defaultStart, params.periodEnd ?? defaultEnd)
  const periodStart = validPeriod?.start ?? defaultStart
  const periodEnd   = validPeriod?.end   ?? defaultEnd
  const dates = eachDayPHT(periodStart, periodEnd)
  const payrollPeriodsForClient = payrollPeriods.map((p) => ({ id: p.id, start: p.start_date, end: p.end_date }))

  const clientIds = [...new Set((detRows ?? []).map((d) => d.client_id).filter((x): x is string => !!x))]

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
  type AddedRow = { id: string; detachment_id: string; guard_id: string; employees: { id: string; full_name: string } | null }

  // DAR-owned sites: sources, conflicts, suggestions and the no-DAR-entry warning. Started now so it
  // runs alongside the reads below; never throws (a failure comes back as darCtx.error).
  const darCtxPromise = loadDarContext({ detachmentIds: targetDetIds, periodStart, periodEnd })

  // Fetch the guard_soundoffs that produced these dtr_entries so the new
  // DMC cell card can show the actual submissions side-by-side. Joined by
  // (detachment_id, work_date range); we group by (guard_id, work_date) on
  // the client. Period range converted to timestamptz bounds in PHT.
  // Sound-offs are read a day wider than the period: a last-night End lands after the final second and its Start can
  // precede the first (lib/dmc/soundoffs-by-guard-date.ts). Cells outside the period are never looked up.
  const soundoffWindow = soundoffFetchWindow(periodStart, periodEnd)

  const [
    idofRows,
    entriesData,
    { data: addedGuardsData },
    { data: siblingDets },
    soundoffsData,
  ] = await Promise.all([
    // ALL of each site's IDOF rows, paged: a missing row would let the saved counts stand in for a covered store.
    fetchAllRows<IdofEntry>(() =>
      (supabase as any)
        .from('idof_entries')
        .select('*')
        // wide-scope-ok: supervisor-portal scope, max 26 detachments
        .in('detachment_id', targetDetIds)
        // Both post types: the per-date figure nets permanent + temporary
        // (augmentation / temporary reduction) and clamps once, so the "over"
        // colouring judges against effective authorization (owner decision 2026-09-24).
        .in('post_type', ['permanent', 'temporary'])),
    // Page through ALL period DTR cells — PostgREST caps any single request at
    // 1000 rows, so the old .limit(5000) silently truncated a multi-detachment
    // supervisor's payroll period and dropped rows from the DMC grid.
    // (.order('id') gives offset paging a stable total order alongside the
    // work_date sort.)
    fetchAllRows<DtrRow>(() =>
      (supabase as any)
        .from('dtr_entries')
        .select(`
          id, guard_id, detachment_id, store_id, work_date,
          hours_worked, hours_rendered, is_extension, status, shift,
          confirmed_at, confirmed_by,
          manually_edited_at, manually_edited_by, edit_reason_code, edit_reason_detail,
          flag_type, source, time_in, time_out, updated_at,
          employees!inner(full_name, guard_code)
        `)
        // wide-scope-ok: supervisor-portal scope, max 26 detachments
        .in('detachment_id', targetDetIds)
        .gte('work_date', periodStart)
        .lte('work_date', periodEnd)
        .order('work_date')
        .order('id', { ascending: true })),
    (supabase as any)
      .from('dmc_added_guards')
      .select('id, detachment_id, guard_id, employees:employees!inner(id, full_name)')
      // wide-scope-ok: supervisor-portal scope, max 26 detachments
      .in('detachment_id', targetDetIds)
      .eq('period_start', periodStart)
      .eq('period_end', periodEnd),
    clientIds.length
      // wide-scope-ok: supervisor-portal scope, max 26 detachments
      ? (supabase as any).from('detachments').select('id').in('client_id', clientIds)
      : { data: [] },
    // Page through ALL period sound-offs — PostgREST caps any single request at
    // 1000 rows, so the old .limit(10000) silently truncated the period and
    // dropped cells from the DMC grid. (.order('id') gives offset paging a
    // stable total order.)
    fetchAllRows<SoundoffRow>(() =>
      (supabase as any)
        .from('guard_soundoffs')
        .select('id, guard_id, detachment_id, type, submitted_at')
        // wide-scope-ok: supervisor-portal scope, max 26 detachments
        .in('detachment_id', targetDetIds)
        .is('deleted_at', null)
        .gte('submitted_at', soundoffWindow.fromTs)
        .lte('submitted_at', soundoffWindow.toTs)
        .order('id', { ascending: true })),
  ])

  // Authorization per site and date (CLAUDE.md invariant 3): permanent IDOF rows decide, else the saved counts; the live
  // temporary delta on top. A shift is judged short only once it has finished, decided here on the server clock.
  const nowMs = getRequestNow()
  const authByDet: Record<string, Record<string, { ds: number; ns: number }>> = {}
  const filledByDet: Record<string, NonNullable<DmcDetachmentBlock['filled']>> = {}
  for (const det of detRows ?? []) {
    const rows = idofRows.filter((r) => r.detachment_id === det.id)
    const ledger = countLedgerForStore(rows, det, idofCoversStore(rows))
    const auth: Record<string, { ds: number; ns: number }> = {}
    const finished: Record<string, { ds: boolean; ns: boolean }> = {}
    for (const date of dates) {
      auth[date] = {
        ds: authorizedGdsForDateWithTemp(ledger, date, 'day').effective,
        ns: authorizedGdsForDateWithTemp(ledger, date, 'night').effective,
      }
      finished[date] = { ds: shiftFinished(det, date, 'DS', nowMs), ns: shiftFinished(det, date, 'NS', nowMs) }
    }
    authByDet[det.id] = auth
    filledByDet[det.id] = {
      hasAuthorization: ledger.some((r) => r.request_type === 'increase' && sumDs(r) + sumNs(r) > 0),
      finished,
    }
  }

  const entries: DtrRow[] = (entriesData ?? []) as DtrRow[]

  // Only what slots a sound-off into its (guard, day) cell; the details load on click.
  type SoundoffRow = {
    id: string; guard_id: string; detachment_id: string
    type: 'start' | 'end' | 'day_off'; submitted_at: string
  }
  const soundoffs: SoundoffRow[] = (soundoffsData ?? []) as SoundoffRow[]

  // Phase 3 — every Phase-2-derived lookup runs in parallel:
  // actor names for the cells' edited-by / confirmed-by tooltips (need actorIds derived from entries),
  // client guard pool (needs allDetIds derived from siblingDets),
  // period-lock check (needs batchIds).
  // The sound-off details (prior audit, extension / undertime, actor names, reused-photo badge) are
  // no longer read here: the card loads them for the clicked cell (lib/dmc/soundoff-summary-action.ts).
  const actorIds = Array.from(new Set([
    ...entries.map((e) => e.manually_edited_by).filter((v): v is string => !!v),
    ...entries.map((e) => e.confirmed_by).filter((v): v is string => !!v),
  ]))
  const allDetIds = ((siblingDets ?? []) as any[]).map((r: any) => r.id)
  const lockBatchIds = [...new Set((detRows ?? []).map((d) => d.batch_id).filter((x): x is string => !!x))]

  const nameByUserId = new Map<string, string>()

  const [
    actorRows,
    poolData,
    { data: closedRows },
  ] = await Promise.all([
    selectInChunks<{ user_id: string; full_name: string | null }>(actorIds, (chunk) =>
      (supabase as any)
        .from('employees')
        .select('user_id, full_name')
        .in('user_id', chunk)),
    // The "Add Guard to DMC" picker pool: on-duty guards across the client,
    // plus guards who were out for only part of this period (they rendered
    // real duty inside it). Chunking + paging live in the shared loader.
    loadDmcGuardPool(supabase, { detachmentIds: allDetIds, periodStart, periodEnd }),
    lockBatchIds.length
      ? (supabase as any)
          .from('payroll_periods')
          .select('id')
          .in('batch_id', lockBatchIds)
          .eq('status', 'closed')
          .lte('start_date', periodEnd)
          .gte('end_date', periodStart)
          .limit(1)
      : Promise.resolve({ data: [] as Array<{ id: string }> }),
  ])

  for (const r of actorRows) {
    if (r.user_id) nameByUserId.set(r.user_id, r.full_name ?? '')
  }
  const periodLocked = ((closedRows ?? []) as Array<unknown>).length > 0

  // Slot sound-offs by (guard, anchored work date, detachment) - the same shared helper for the McDonald's and Planet
  // Sports DTR grids and the supervisors-portal DMC. The work date (a night End sounded off next morning lands on the
  // shift's day) is resolved over the guards' sound-offs at ALL detachments (a Start / closing End may sit outside the
  // detachments shown); those extra rows only feed the date rule and are never rendered or sent to the client.
  const anchorRows = await loadSoundoffAnchorRows(soundoffs.map((s) => s.guard_id), soundoffWindow)
  const soundoffSlots = buildSoundoffSlots(soundoffs, anchorRows)

  const addedByDet = new Map<string, Array<{ guardId: string; guardName: string; dmcAddedGuardId: string }>>()
  for (const r of (addedGuardsData ?? []) as AddedRow[]) {
    if (!addedByDet.has(r.detachment_id)) addedByDet.set(r.detachment_id, [])
    addedByDet.get(r.detachment_id)!.push({
      guardId: r.guard_id,
      guardName: r.employees?.full_name ?? '(unnamed)',
      dmcAddedGuardId: r.id,
    })
  }

  // Pre-fetched in Phase 3 by the shared loader — already in picker shape.
  const clientGuardPool: DmcPoolGuard[] = poolData

  const guardsByDet = new Map<string, Map<string, Map<string, DtrRow>>>()
  for (const e of entries) {
    if (!guardsByDet.has(e.detachment_id)) guardsByDet.set(e.detachment_id, new Map())
    const byGuard = guardsByDet.get(e.detachment_id)!
    if (!byGuard.has(e.guard_id)) byGuard.set(e.guard_id, new Map())
    byGuard.get(e.guard_id)!.set(e.work_date, e)
  }

  // Rostered guards (today's roster). Listed without records only when the period shown contains today: today's roster is not
  // a past period's.
  const rosteredByDet = await loadRosteredGuards(supabase, {
    detachmentIds: targetDetIds, pool: clientGuardPool, poolDetachmentIds: allDetIds, periodStart, periodEnd,
  })
  const listRostered = periodStart <= today && today <= periodEnd

  const darCtx = await darCtxPromise
  const detachmentBlocks: DmcDetachmentBlock[] = []
  for (const tDetId of targetDetIds) {
    const det = detMap.get(tDetId)
    if (!det) continue
    const byGuard = guardsByDet.get(tDetId) ?? new Map<string, Map<string, DtrRow>>()
    const addedHere = addedByDet.get(tDetId) ?? []
    const addedIds = new Set(addedHere.map((g) => g.guardId))
    const guards: GuardRow[] = []

    for (const [guardId, byDate] of byGuard) {
      const first = [...byDate.values()][0]
      const guardName = first.employees.full_name
      const days: Record<string, DayCell> = {}
      let total = 0
      for (const date of dates) {
        const e = byDate.get(date)
        if (!e) { days[date] = null; continue }
        days[date] = buildDmcDayCell(e, slotSoundoffIds(soundoffSlots, guardId, date, tDetId), nameByUserId)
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
    const existingGuardIds = new Set(guards.map((g) => g.guardId))
    for (const a of addedHere) {
      if (existingGuardIds.has(a.guardId)) continue
      const emptyDays: Record<string, DayCell> = {}
      for (const date of dates) emptyDays[date] = null
      guards.push({ guardId: a.guardId, guardName: a.guardName, days: emptyDays, totalHours: 0, manuallyAdded: true, dmcAddedGuardId: a.dmcAddedGuardId })
    }
    if (listRostered) {
      const listedIds = new Set(guards.map((g) => g.guardId))
      for (const r of rosteredByDet.get(tDetId) ?? []) {
        if (listedIds.has(r.id)) continue
        const emptyDays: Record<string, DayCell> = {}
        for (const date of dates) emptyDays[date] = null
        guards.push({ guardId: r.id, guardName: r.fullName, days: emptyDays, totalHours: 0, rosterOnly: true })
      }
    }
    guards.sort((a, b) => a.guardName.localeCompare(b.guardName))
    const detTotal = guards.reduce((acc, g) => acc + g.totalHours, 0)
    detachmentBlocks.push({
      detachmentId: det.id,
      detachmentName: det.name,
      guards,
      totalHours: Math.round(detTotal * 100) / 100,
      authByDate: authByDet[tDetId] ?? {},
      filled: filledByDet[tDetId],
      primarySa: null as string | null,
      clientGuardPool,
    })
  }

  const [amendable, blankDayFacts] = await Promise.all([
    darAmendableDates(supabase, { detachmentIds: [...darCtx.ownedByDet.keys()], dates }),
    loadBlankDayFacts(supabase, {
      detachmentIds: targetDetIds,
      guardIds: [...new Set([...rosteredByDet.values()].flatMap((rows) => rows.map((r) => r.id)))],
      periodStart, periodEnd, today,
    }),
  ])
  const { darConflictCount } = decorateDarBlocks({
    blocks: detachmentBlocks, darCtx, amendable: amendable.byDetachment, entriesByDet: guardsByDet, dates, today,
  })
  const darNotice = joinDarNotices(darCtx.error, amendable.error)
  // "Off" or not recorded, for rostered guards' empty dates. After the DAR decoration: a date with a sound-off suggestion is never "Off".
  for (const block of detachmentBlocks) {
    const rosteredIds = new Set((rosteredByDet.get(block.detachmentId) ?? []).map((r) => r.id))
    for (const guard of block.guards) {
      if (!rosteredIds.has(guard.guardId)) continue
      guard.blankDays = blankDays({
        facts: blankDayFacts, detachmentId: block.detachmentId, guard, dates, today,
        suggested: block.dar?.suggestions[guard.guardId], allowOff: !darCtx.error,
      })
    }
  }
  // Resolving a conflict can rewrite the DAR: an admin needs Manhour edit (resolveDarConflict gates on it).
  // A supervisor is admitted by per-date coverage, which `dar.canAmendDates` already carries.
  const canResolveConflicts = canResolveDmcConflicts(isAdmin, isAdmin ? await getAdminAccess() : null)

  const totalGuards         = new Set(detachmentBlocks.flatMap((b) => b.guards.map((g) => g.guardId))).size
  const totalConfirmed      = entries.filter((e) => e.confirmed_at).length
  const totalExtensions     = entries.filter((e) => e.is_extension).length
  const unconfirmedCount    = entries.filter((e) => !e.confirmed_at).length
  const needsAttentionCount = entries.filter((e) => e.flag_type && e.flag_type !== 'extension').length + darConflictCount
  const editedCount         = entries.filter((e) => e.manually_edited_at).length

  // periodLocked was computed from closedRows in Phase 3. Admins still see
  // the chip as a warning but their actions go through (server actions
  // enforce the actual lock).

  // Permission context the SoundoffCellCard uses to gate Edit / Delete /
  // Create buttons. saDetachmentIds comes from the parent (where access is
  // in scope); for an admin we leave it empty since `isAdmin` already grants
  // everything.
  const viewer = {
    userId: viewerUserId,
    isAdmin,
    saDetachmentIds: viewerSaDetachmentIds,
    // The viewer's own employee ids: their own DTR cells get no write buttons (the server refuses them, #3259).
    ownEmployeeIds: await viewerOwnEmployeeIds(viewerUserId, isAdmin),
  }

  // F5: DMC signed badge — read-only status for the primary detachment + period.
  // The session read of dmc_documents is limited by RLS to dmc_viewer_detachment_ids(). The portal's own gate
  // (detachment_supervisors rows of the resolved employee) can admit a viewer that helper does not (for example a
  // login linked to two primary employee rows), so the session read returned nothing and the badge wrongly said
  // "not signed" (#2540). So the status comes from the service client, reading ONLY signed_at / sign_method (never
  // the document; client_id only for the check below), and only for a detachment the portal's own access check
  // (access.detachmentIds) admits. Like the staff policy, a non-admin sees only a row of the store's CURRENT client
  // (a store that moved clients must not show the old client's signature); the current client is embedded in the same query. payroll_periods stays on the session
  // client: any active user reads it. A failed read is "unavailable", never "not signed", and never throws into the chart.
  let dmcSignedAt: string | null = null
  let dmcSignMethod: string | null = null
  let dmcStatusUnavailable = false
  const primaryDetId = targetDetIds[0] ?? null
  if (primaryDetId && accessDetachmentIds.includes(primaryDetId)) {
    try {
      const { data: ppRow, error: ppErr } = await (supabase as any)
        .from('payroll_periods')
        .select('period_code')
        .lte('start_date', periodStart)
        .gte('end_date', periodEnd)
        .limit(1)
        .maybeSingle()
      if (ppErr) {
        dmcStatusUnavailable = true
      } else {
        const periodCode = (ppRow as { period_code: string } | null)?.period_code
        if (periodCode) {
          const { data: dmcDoc, error: dmcErr } = await (createAdminClient() as any)
            .from('dmc_documents')
            .select('signed_at, sign_method, client_id, detachments!detachment_id(client_id)')
            .eq('detachment_id', primaryDetId)
            .eq('period_code', periodCode)
            .eq('period_type', 'payroll')
            .is('voided_at', null)
            .limit(1)
            .maybeSingle()
          if (dmcErr) {
            dmcStatusUnavailable = true
          } else {
            const doc = dmcDoc as {
              signed_at: string | null; sign_method: string | null; client_id: string | null
              detachments: { client_id: string | null } | null
            } | null
            if (doc) {
              // The store's CURRENT client rides in this same statement (as the policy checks it), not a snapshot
              // taken earlier in the render. Without it, ownership is unknown: unavailable, never "not signed".
              if (!isAdmin && (!doc.detachments || Array.isArray(doc.detachments))) {
                dmcStatusUnavailable = true
              } else if (isAdmin || doc.client_id === doc.detachments?.client_id) {
                dmcSignedAt = doc.signed_at ?? null
                dmcSignMethod = doc.sign_method ?? null
              }
            }
          }
        }
      }
    } catch {
      dmcStatusUnavailable = true
    }
  }

  const dmcBadge = dmcStatusUnavailable
    ? (
      <StatusChip tone="neutral">DMC status unavailable</StatusChip>
    )
    : dmcSignedAt
    ? (
      <span className="inline-flex items-center gap-1 rounded-full bg-green-50 border border-green-200 px-2.5 py-0.5 text-xs font-medium text-green-700">
        DMC signed &#10003; {dmcSignMethod ? `(${dmcSignMethod})` : ''}
      </span>
    )
    : (
      <span className="inline-flex items-center gap-1 rounded-full bg-amber-50 border border-amber-200 px-2.5 py-0.5 text-xs font-medium text-amber-700">
        DMC not signed
      </span>
    )

  return (
    <>
      <div className="px-6 pt-4 pb-0 flex items-center gap-3">
        {dmcBadge}
      </div>
      <DtrPivotTable
        detachmentBlocks={detachmentBlocks}
        dates={dates}
        periodStart={periodStart}
        periodEnd={periodEnd}
        payrollPeriods={payrollPeriodsForClient}
        stats={{ totalGuards, totalConfirmed, totalExtensions, unconfirmedCount, needsAttentionCount, editedCount }}
        confirmedDetachmentIds={targetDetIds}
        realtimeDetachmentIds={targetDetIds}
        saOptions={[]}
        currentSaFilter={null}
        isAdmin={isAdmin}
        periodLocked={periodLocked}
        currentStatusFilter={params.status ?? ''}
        currentSearch={params.q ?? ''}
        revalidatePath="/dashboard/supervisors-portal/dmc"
        viewer={viewer}
        soundoffSurface="supervisor-dmc"
        // Every target detachment comes from access.detachmentIds (admin: all; supervisor: their
        // detachment_supervisors rows) — the same scope scopeError checks — so all are editable.
        rosterEditableDetachmentIds={targetDetIds}
        canResolveConflicts={canResolveConflicts}
        darNotice={darNotice}
        // Owner decision 2026-12-29: day and night are listed apart, so each section compares with its authorized headcount.
        splitByShift
        supervisorView
      />
    </>
  )
}

function DmcSkeleton() {
  return (
    <div className="p-6 space-y-5">
      <div className="flex items-start justify-between">
        <div className="space-y-2">
          <Skeleton className="h-6 w-40" />
          <Skeleton className="h-4 w-64" />
        </div>
        <div className="flex gap-2">
          <Skeleton className="h-9 w-32 rounded-lg" />
          <Skeleton className="h-9 w-24 rounded-lg" />
        </div>
      </div>
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
        {Array.from({ length: 4 }).map((_, i) => (
          <Skeleton key={i} className="h-20 rounded-xl" />
        ))}
      </div>
      <div className="bg-white rounded-xl border border-gray-200 overflow-x-auto">
        <div className="bg-gray-50 border-b border-gray-200 px-4 py-3 flex gap-4">
          {Array.from({ length: 8 }).map((_, i) => (
            <Skeleton key={i} className="h-4 w-20" />
          ))}
        </div>
        {Array.from({ length: 10 }).map((_, i) => (
          <div key={i} className="flex items-center gap-4 border-b border-gray-100 last:border-0 px-4 py-3">
            <Skeleton className="h-4 w-32" />
            <Skeleton className="h-4 w-16" />
            <Skeleton className="h-4 w-16" />
            <Skeleton className="h-4 w-16" />
            <Skeleton className="h-4 w-16" />
            <Skeleton className="h-4 w-16" />
            <Skeleton className="h-4 w-16" />
            <Skeleton className="h-4 w-20 ml-auto" />
          </div>
        ))}
      </div>
    </div>
  )
}
