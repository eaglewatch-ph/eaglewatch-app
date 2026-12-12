// Server reader for the client exam summary.
//
// Builds one row per deployed guard of the client, grouped by the Security
// Assistant who supervises their store, with two banks of scores per column:
//   • the SA-typed client-sheet score (client_exam_scores)
//   • the guard's best in-app attempt inside the quarter (training_exam_attempts)
//
// Store / Status / Guard Name are never typed on the page — they are derived
// here from the deployment masterlist plus duty history, so fixing a guard's
// deployment fixes the page.

import { createClient } from '@/lib/supabase/server'
import { selectAllInChunks } from '@/lib/supabase/chunked-in'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { EMPLOYEE_INACTIVE_STATUSES } from '@/lib/employee-statuses'
import { DETACHMENT_ACTIVE_STATUSES } from '@/lib/detachment-statuses'
import {
  manageableQuarterKeys,
  openPeriodKeys,
  quarterKeyForDate,
  quarterLabel,
  quarterRange,
  resolvePeriod,
} from './periods'
import { loadOpenPeriodKeys } from './open-periods'
import {
  computeStats,
  deriveGuardStatus,
  deriveStoreLabel,
  groupBySupervisor,
  isExamRosterEligible,
  isExamRowFilter,
  resolveExamHomeStore,
  resolveSlotHome,
  type DutyStoreDay,
  type SlotLinkRef,
} from './summary-pure'
import type {
  AppExamCell,
  ClientExamCell,
  ClientExamDef,
  ExamGuardRow,
  ExamSummaryPayload,
} from './types'

/** The position on `detachment_supervisors` that owns a McDonald's store. */
const FIELD_SUPERVISOR_POSITION = 'Security Assistant'

type Supa = Awaited<ReturnType<typeof createClient>>

export interface LoadExamSummaryArgs {
  supabase: Supa
  clientName: string
  /**
   * The quarter from the URL, unvalidated. Resolved here against the client's
   * OPEN quarters — the page and the CSV export share this so a link can never
   * render one quarter and export another.
   */
  requestedPeriod: string | undefined
  isAdmin: boolean
  /** null = every store (admin); [] = no scope at all. */
  accessibleDetachmentIds: string[] | null
  canEdit: boolean
  /** Admin tier + write on `reports-sa` — may open/close quarters. */
  canManagePeriods?: boolean
  /** URL-backed SA filter; echoed back on the payload after validation. */
  saFilter?: string
  /** URL-backed row filter (`?filter=`); echoed back after validation. */
  rowFilter?: string
  nowMs?: number
}

interface DefRow {
  exam_key: string
  label: string
  short_label: string | null
  kind: 'score' | 'text'
  max_score: number | null
  pass_score: number | null
  position: number
  training_exam_id: string | null
  training_exams: { draw_count: number | null; pass_pct: number | null } | null
}

interface AttemptRow {
  employee_id: string
  exam_id: string
  score_pct: number | null
  passed: boolean | null
  submitted_at: string
  drawn_question_ids: unknown
}

export async function loadClientExamDefs(
  supabase: Supa,
  clientId: string,
): Promise<ClientExamDef[]> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data } = await (supabase as any)
    .from('client_exam_defs')
    .select('exam_key, label, short_label, kind, max_score, pass_score, position, training_exam_id, training_exams(draw_count, pass_pct)')
    .eq('client_id', clientId)
    .eq('active', true)
    .order('position')

  return ((data ?? []) as DefRow[]).map((d) => ({
    examKey: d.exam_key,
    label: d.label,
    shortLabel: d.short_label ?? d.label,
    kind: d.kind,
    maxScore: d.max_score,
    passScore: d.pass_score,
    position: d.position,
    trainingExamId: d.training_exam_id,
    appQuestionCount: d.training_exams?.draw_count ?? null,
    appPassPct: d.training_exams?.pass_pct ?? null,
  }))
}

export async function loadClientExamSummary(
  args: LoadExamSummaryArgs,
): Promise<ExamSummaryPayload> {
  const { supabase, clientName, requestedPeriod, isAdmin, accessibleDetachmentIds, canEdit } = args
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const supaAny = supabase as any

  const { data: clientRow } = await supaAny
    .from('clients')
    .select('id')
    .eq('name', clientName)
    .maybeSingle()
  const clientId: string | undefined = clientRow?.id

  // Which quarters are open is data, not code — resolve the requested one
  // against them before anything else keys off the period.
  const quarterKeys = clientId ? await loadOpenPeriodKeys(supaAny, clientId) : openPeriodKeys(null)
  const { periodKey, closedRequest } = resolvePeriod(requestedPeriod, quarterKeys)
  const range = quarterRange(periodKey)
  const canManagePeriods = args.canManagePeriods ?? false

  const emptyPayload = (): ExamSummaryPayload => ({
    periodKey,
    periodLabel: quarterLabel(periodKey),
    quarterKeys,
    closedRequest,
    closedRequestLabel: closedRequest ? quarterLabel(closedRequest) : null,
    canManagePeriods,
    manageableQuarters: canManagePeriods ? manageableQuarterKeys(quarterKeys, args.nowMs ?? Date.now()) : [],
    defs: [],
    groups: [],
    stats: computeStats([], []),
    supervisors: [],
    supervisedStoreCounts: {},
    saFilter: args.saFilter ?? 'all',
    rowFilter: isExamRowFilter(args.rowFilter) ? args.rowFilter : 'all',
    isAdmin,
    canEdit,
    scopedStoreCount: 0,
    totalStoreCount: 0,
    emptyScope: !isAdmin && (accessibleDetachmentIds?.length ?? 0) === 0,
  })

  if (!clientId) return emptyPayload()

  // ── the client's stores, and the slice this viewer may see ──────────────
  const [defs, { data: detachmentRows }] = await Promise.all([
    loadClientExamDefs(supabase, clientId),
    supaAny.from('detachments').select('id, name, status').eq('client_id', clientId).order('name'),
  ])

  // Active stores only. McDonald's carries 107 `terminated` detachments beside
  // its 117 live ones; counting those would put "of 224" in the header and let a
  // guard still pointed at a closed store surface with its name in the Store
  // column. The Manpower tab's universe is the same 117 (it then narrows again
  // to whatever still has a live IDOF requirement — a forecasting filter, not a
  // roster one, so it is deliberately NOT applied here: a store with no current
  // requirement can still have a guard who sat the exam).
  const allDetachments = ((detachmentRows ?? []) as { id: string; name: string; status: string }[])
    .filter((d) => (DETACHMENT_ACTIVE_STATUSES as readonly string[]).includes(d.status))
  const detachmentNames = new Map(allDetachments.map((d) => [d.id, d.name]))
  const allIds = allDetachments.map((d) => d.id)
  const scopedIds =
    accessibleDetachmentIds === null
      ? allIds
      : allIds.filter((id) => accessibleDetachmentIds.includes(id))

  if (defs.length === 0 || scopedIds.length === 0) {
    const payload = emptyPayload()
    payload.defs = defs
    payload.totalStoreCount = allIds.length
    return payload
  }

  // ── guards + supervisors + already-encoded scores + duty history ────────
  // The scoped id list can be all 223 McDonald's stores for an admin, so every
  // `.in('detachment_id', …)` here goes through the chunk+page helper.
  const [guardRows, supervisorRows, scoreRows, dutyRows, slotRows, recencyRows] = await Promise.all([
    selectAllInChunks<{
      id: string
      full_name: string | null
      guard_code: string | null
      position: string | null
      status: string | null
      detachment_id: string | null
      user_id: string | null
      linked_user_ids: string[] | null
    }>(scopedIds, (ids) =>
      supaAny
        .from('employees')
        .select('id, full_name, guard_code, position, status, detachment_id, user_id, linked_user_ids')
        .in('detachment_id', ids)
        // Active workforce = everyone whose employment has not been terminated.
        // A guard on leave, under investigation or mid-AWOL-process is still on
        // the books and still GADC-examinable, so the cut is the five permanent
        // -out statuses — NOT "currently at post".
        .not('status', 'in', `(${EMPLOYEE_INACTIVE_STATUSES.join(',')})`)
        .eq('employee_type', 'guard'),
    ),
    selectAllInChunks<{ detachment_id: string; employee_id: string }>(scopedIds, (ids) =>
      supaAny
        .from('detachment_supervisors')
        .select('detachment_id, employee_id')
        .in('detachment_id', ids)
        .eq('position', FIELD_SUPERVISOR_POSITION),
    ),
    fetchAllRows<{
      employee_id: string
      exam_key: string
      score: number | null
      note: string | null
      encoded_by: string | null
      encoded_at: string
    }>(() =>
      supaAny
        .from('client_exam_scores')
        .select('employee_id, exam_key, score, note, encoded_by, encoded_at')
        .eq('client_id', clientId)
        .eq('period', periodKey),
    ),
    supaAny.rpc('client_exam_duty_stores', {
      p_client_id: clientId,
      p_start: range.start,
      p_end: range.end,
    }),
    // Manpower masterlist slot links — the live deployment truth. A guard's
    // slot decides which store (and so which SA group) they belong to; the
    // employee record's detachment_id routinely lags a transfer.
    fetchAllRows<{ detachment_id: string; slot_number: number; employee_id: string }>(() =>
      supaAny
        .from('branch_guard_slots')
        .select('detachment_id, slot_number, employee_id')
        .not('employee_id', 'is', null),
    ),
    // Duty recency — "does this guard still work for this client?". Kept apart
    // from the in-quarter duty RPC above because it deliberately looks OUTSIDE
    // the quarter (and outside the client) to catch a guard who has since moved
    // on, or one whose employee record is stale but who is still on the rota.
    supaAny.rpc('client_exam_duty_recency', { p_client_id: clientId }),
  ])

  const assigned = guardRows.filter((g) => g.full_name)
  const assignedIds = new Set(assigned.map((g) => g.id))

  // ── slot-link home per guard (this client's active stores only) ─────────
  const slotLinksByGuard = new Map<string, SlotLinkRef[]>()
  for (const s of slotRows) {
    if (!detachmentNames.has(s.detachment_id)) continue
    const bucket = slotLinksByGuard.get(s.employee_id)
    const link: SlotLinkRef = { detachmentId: s.detachment_id, slotNumber: s.slot_number }
    if (bucket) bucket.push(link)
    else slotLinksByGuard.set(s.employee_id, [link])
  }

  // ── guards who MAN this client's posts without being assigned to one ────
  // The Manpower board carries them in a store's slot while their employee
  // record still points at their home detachment (borrowed in, or a pending
  // transfer). GADC examines whoever mans the store, so they belong on this
  // page — scoped by where they actually worked, which is a real scope check,
  // not a widening: a viewer only sees them if they worked a store the viewer
  // supervises.
  const scopedIdSet = new Set(scopedIds)
  const dutyPairs = ((dutyRows?.data ?? []) as {
    employee_id: string
    detachment_id: string
    days: number
  }[]).filter((r) => detachmentNames.has(r.detachment_id))

  // Per-guard duty days by store — the tiebreak for a guard linked in more
  // than one slot (a Group Reliever sits on every branch of their group).
  const dutyDaysByGuardDet = new Map<string, Map<string, number>>()
  for (const row of dutyPairs) {
    let bucket = dutyDaysByGuardDet.get(row.employee_id)
    if (!bucket) {
      bucket = new Map()
      dutyDaysByGuardDet.set(row.employee_id, bucket)
    }
    bucket.set(row.detachment_id, (bucket.get(row.detachment_id) ?? 0) + (Number(row.days) || 0))
  }

  const EMPTY_DUTY = new Map<string, number>()
  const slotHomeByGuard = new Map<string, string>()
  for (const [empId, links] of slotLinksByGuard) {
    const home = resolveSlotHome(links, dutyDaysByGuardDet.get(empId) ?? EMPTY_DUTY)
    if (home) slotHomeByGuard.set(empId, home)
  }

  // Guards slot-linked to a store in scope whose employee record points
  // somewhere else entirely (another client, or nowhere) — they belong on this
  // page under the store that mans them (live: San Pablo linked at Northgrove
  // while his record still said SJDM Mulawin).
  const slotMemberIds = Array.from(slotHomeByGuard.entries())
    .filter(([empId, home]) => scopedIdSet.has(home) && !assignedIds.has(empId))
    .map(([empId]) => empId)
  const slotMemberRows = slotMemberIds.length
    ? await selectAllInChunks<typeof guardRows[number]>(slotMemberIds, (ids) =>
        supaAny
          .from('employees')
          .select('id, full_name, guard_code, position, status, detachment_id, user_id, linked_user_ids')
          .in('id', ids)
          .not('status', 'in', `(${EMPLOYEE_INACTIVE_STATUSES.join(',')})`)
          .eq('employee_type', 'guard'),
      )
    : []
  const memberIds = new Set([...assignedIds, ...slotMemberRows.map((g) => g.id)])

  const visitorDays = new Map<string, number>()
  for (const row of dutyPairs) {
    if (memberIds.has(row.employee_id)) continue
    if (!scopedIdSet.has(row.detachment_id)) continue
    visitorDays.set(
      row.employee_id,
      (visitorDays.get(row.employee_id) ?? 0) + (Number(row.days) || 0),
    )
  }

  const visitorRows = visitorDays.size
    ? await selectAllInChunks<typeof guardRows[number]>(
        Array.from(visitorDays.keys()),
        (ids) =>
          supaAny
            .from('employees')
            .select('id, full_name, guard_code, position, status, detachment_id, user_id, linked_user_ids')
            .in('id', ids)
            .not('status', 'in', `(${EMPLOYEE_INACTIVE_STATUSES.join(',')})`)
            .eq('employee_type', 'guard'),
      )
    : []

  const visitorIds = new Set(visitorRows.map((g) => g.id))
  // An assigned guard whose slot link points OUTSIDE the viewer's scope mans
  // another SA's store — the slot is the deployment truth, so they drop off
  // this viewer's roster (live: [name removed]'s record said Store 146, but his
  // slot is Quezon Ave Ligaya — not SA Claro's guard).
  const inScopeHome = (g: typeof guardRows[number]) => {
    const home = slotHomeByGuard.get(g.id)
    return home === undefined || scopedIdSet.has(home)
  }
  // ── who can actually be examined ────────────────────────────────────────
  // Being reachable through a store is not the same as belonging on the sheet.
  // Two kinds of name reached it and shouldn't have: guards who have moved to a
  // different client (JO Marlon reported Delos Santos and Saludares as "wala sa
  // akin"), and guards out on discipline/AWOL who never worked the quarter
  // (Angeles has no duty record at all — his SA typed "resigned" into the
  // feedback box rather than a score). Both inflate every SA's encoded X/Y.
  const recencyByGuard = new Map(
    ((recencyRows?.data ?? []) as {
      employee_id: string
      last_client_day: string | null
      last_any_day: string | null
    }[]).map((r) => [r.employee_id, r]),
  )
  // A NUMERIC score means an SA really did examine this guard — that row stays
  // on the sheet whatever else is true, so their work never disappears and the
  // number stays editable. A text-only cell is a note, not exam data.
  const encodedScoreIds = new Set(
    scoreRows.filter((r) => r.score !== null).map((r) => r.employee_id),
  )
  const clientDetachmentIds = new Set(allIds)
  const isEligible = (g: typeof guardRows[number]) =>
    isExamRosterEligible({
      status: g.status,
      assignedToClient: !!g.detachment_id && clientDetachmentIds.has(g.detachment_id),
      // dutyDaysByGuardDet, not dutyByGuard — the latter is built further down
      // and is keyed off the very roster being decided here.
      dutyDaysInQuarter: Array.from(
        (dutyDaysByGuardDet.get(g.id) ?? EMPTY_DUTY).values(),
      ).reduce((sum, days) => sum + days, 0),
      lastClientDay: recencyByGuard.get(g.id)?.last_client_day ?? null,
      lastAnyDay: recencyByGuard.get(g.id)?.last_any_day ?? null,
      quarterEnd: range.end,
      hasEncodedScore: encodedScoreIds.has(g.id),
    })

  const guards = [
    ...assigned.filter(inScopeHome),
    ...slotMemberRows.filter((g) => g.full_name),
    ...visitorRows.filter((g) => g.full_name),
  ].filter(isEligible)
  const guardIds = new Set(guards.map((g) => g.id))

  // ── supervisor names ────────────────────────────────────────────────────
  const supervisorIds = Array.from(new Set(supervisorRows.map((r) => r.employee_id)))
  const { data: supervisorEmployees } = supervisorIds.length
    ? await supaAny.from('employees').select('id, full_name').in('id', supervisorIds)
    : { data: [] as { id: string; full_name: string | null }[] }
  const supervisorNames = new Map(
    ((supervisorEmployees ?? []) as { id: string; full_name: string | null }[]).map((e) => [
      e.id,
      e.full_name ?? 'Unnamed supervisor',
    ]),
  )
  const supervisorByDetachment = new Map(
    supervisorRows.map((r) => [r.detachment_id, r.employee_id]),
  )

  // ── who encoded what ────────────────────────────────────────────────────
  const encoderIds = Array.from(
    new Set(scoreRows.map((r) => r.encoded_by).filter((id): id is string => !!id)),
  )
  const { data: encoderProfiles } = encoderIds.length
    ? await supaAny.from('profiles').select('id, full_name').in('id', encoderIds)
    : { data: [] as { id: string; full_name: string | null }[] }
  const encoderNames = new Map(
    ((encoderProfiles ?? []) as { id: string; full_name: string | null }[]).map((p) => [
      p.id,
      p.full_name ?? 'Unknown',
    ]),
  )

  // ── duty history → covered stores per guard ─────────────────────────────
  const dutyByGuard = new Map<string, DutyStoreDay[]>()
  for (const row of dutyPairs) {
    if (!guardIds.has(row.employee_id)) continue
    const name = detachmentNames.get(row.detachment_id)
    if (!name) continue
    const bucket = dutyByGuard.get(row.employee_id)
    const entry: DutyStoreDay = {
      detachmentId: row.detachment_id,
      detachmentName: name,
      days: Number(row.days) || 0,
    }
    if (bucket) bucket.push(entry)
    else dutyByGuard.set(row.employee_id, [entry])
  }

  /**
   * The store a borrowed-in guard is judged against: the one they worked most
   * inside the viewer's scope. Drives their supervisor group, their edit
   * permission, and the store stamped on any score they're given.
   */
  function anchorStoreFor(employeeId: string): string | null {
    const duty = (dutyByGuard.get(employeeId) ?? []).filter((d) => scopedIdSet.has(d.detachmentId))
    if (duty.length === 0) return null
    return duty.reduce((best, d) => (d.days > best.days ? d : best)).detachmentId
  }

  // ── in-app attempts ─────────────────────────────────────────────────────
  const examIds = defs
    .map((d) => d.trainingExamId)
    .filter((id): id is string => !!id)
  const attempts = examIds.length
    ? await fetchAllRows<AttemptRow>(() =>
        supaAny
          .from('training_exam_attempts')
          .select('employee_id, exam_id, score_pct, passed, submitted_at, drawn_question_ids')
          .in('exam_id', examIds)
          .not('submitted_at', 'is', null),
      )
    : []

  // Best attempt inside the quarter, and the most recent attempt before it —
  // the faint "passed Q4 '25 · 90%" hint the design calls for.
  const bestInQuarter = new Map<string, { attempt: AttemptRow; count: number }>()
  const latestBefore = new Map<string, AttemptRow>()
  for (const a of attempts) {
    if (!guardIds.has(a.employee_id)) continue
    const key = `${a.employee_id}:${a.exam_id}`
    const inQuarter = a.submitted_at >= range.startIso && a.submitted_at <= range.endIso
    if (inQuarter) {
      const current = bestInQuarter.get(key)
      if (!current) bestInQuarter.set(key, { attempt: a, count: 1 })
      else {
        current.count++
        if ((a.score_pct ?? -1) > (current.attempt.score_pct ?? -1)) current.attempt = a
      }
    } else if (a.submitted_at < range.startIso) {
      const prev = latestBefore.get(key)
      // Prefer a pass, then recency — "passed Q4 '25" beats "failed Q1 '26".
      if (
        !prev ||
        (!!a.passed && !prev.passed) ||
        (!!a.passed === !!prev.passed && a.submitted_at > prev.submitted_at)
      ) {
        latestBefore.set(key, a)
      }
    }
  }

  // ── assemble rows ───────────────────────────────────────────────────────
  const scoresByGuard = new Map<string, Map<string, ClientExamCell>>()
  for (const row of scoreRows) {
    if (!guardIds.has(row.employee_id)) continue
    let bucket = scoresByGuard.get(row.employee_id)
    if (!bucket) {
      bucket = new Map()
      scoresByGuard.set(row.employee_id, bucket)
    }
    bucket.set(row.exam_key, {
      score: row.score,
      note: row.note,
      encodedByName: row.encoded_by ? encoderNames.get(row.encoded_by) ?? null : null,
      encodedAt: row.encoded_at,
    })
  }

  const editableIds =
    accessibleDetachmentIds === null ? null : new Set(accessibleDetachmentIds)

  const rows: ExamGuardRow[] = guards.map((g) => {
    const duty = dutyByGuard.get(g.id) ?? []
    const isVisitor = visitorIds.has(g.id)
    // The Manpower slot link outranks the employee record's detachment — the
    // masterlist is curated live, the record lags transfers. A borrowed-in
    // visitor (no slot, no assignment here) is grouped and stamped against the
    // store they worked most. `resolveExamHomeStore` is shared with the save
    // action, so the row this grid renders as editable is the row the server
    // will accept.
    const assignedDetachmentId =
      g.detachment_id && detachmentNames.has(g.detachment_id) ? g.detachment_id : null
    const homeId = resolveExamHomeStore({
      slotHome: slotHomeByGuard.get(g.id) ?? null,
      assignedDetachmentId,
      assignedInScope: !!assignedDetachmentId && scopedIdSet.has(assignedDetachmentId),
      dutyAnchorInScope: anchorStoreFor(g.id),
    })
    const { status, source } = deriveGuardStatus(g.position, duty)
    const assignedName = homeId ? detachmentNames.get(homeId) ?? null : null
    const { storeLabel, coveredStoreNames, storeRefs } = deriveStoreLabel(
      status,
      homeId && assignedName ? { id: homeId, name: assignedName } : null,
      duty,
    )
    const supervisorId = homeId ? supervisorByDetachment.get(homeId) ?? null : null
    const hasAppAccount = !!g.user_id || (g.linked_user_ids ?? []).length > 0
    const encoded = scoresByGuard.get(g.id)

    const gadc: Record<string, ClientExamCell> = {}
    const app: Record<string, AppExamCell> = {}
    for (const def of defs) {
      gadc[def.examKey] = encoded?.get(def.examKey) ?? {
        score: null,
        note: null,
        encodedByName: null,
        encodedAt: null,
      }
      app[def.examKey] = deriveAppCell(def, g.id, hasAppAccount, bestInQuarter, latestBefore)
    }

    return {
      employeeId: g.id,
      guardCode: g.guard_code,
      fullName: g.full_name ?? '',
      detachmentId: homeId,
      detachmentName: assignedName,
      borrowedIn: isVisitor,
      storeLabel,
      storeRefs,
      coveredStoreNames,
      status,
      statusSource: source,
      employmentStatus: g.status,
      supervisorId,
      supervisorName: supervisorId
        ? supervisorNames.get(supervisorId) ?? 'Unnamed supervisor'
        : 'Unassigned',
      hasAppAccount,
      gadc,
      app,
      editable: canEdit && (editableIds === null || (!!homeId && editableIds.has(homeId))),
    }
  })

  // Stores each SA is assigned across the whole client — the figure the
  // Manpower tab shows in its group headers.
  const supervisedStoreCounts: Record<string, number> = {}
  for (const key of new Set(supervisorRows.map((r) => r.employee_id))) {
    supervisedStoreCounts[key] = new Set(
      supervisorRows.filter((r) => r.employee_id === key).map((r) => r.detachment_id),
    ).size
  }

  const groups = groupBySupervisor(rows, defs, supervisedStoreCounts)
  const supervisors = groups.map((g) => ({ id: g.supervisorId, name: g.supervisorName }))
  const todayPht = new Date((args.nowMs ?? Date.now()) + 8 * 3600 * 1000).toISOString().slice(0, 10)

  return {
    periodKey,
    periodLabel: quarterLabel(periodKey),
    quarterKeys,
    closedRequest,
    closedRequestLabel: closedRequest ? quarterLabel(closedRequest) : null,
    canManagePeriods,
    manageableQuarters: canManagePeriods ? manageableQuarterKeys(quarterKeys, args.nowMs ?? Date.now()) : [],
    defs,
    groups,
    stats: computeStats(rows, defs),
    supervisors,
    supervisedStoreCounts,
    // Only honour a filter that still matches a supervisor on this page, so a
    // stale link (reassigned SA, narrowed scope) falls back to showing all.
    saFilter:
      args.saFilter && supervisors.some((s) => (s.id ?? '__unassigned__') === args.saFilter)
        ? args.saFilter
        : 'all',
    // Same treatment for the row filter: a hand-typed or stale `?filter=` value
    // that is not one of the six the `<select>` offers falls back to showing
    // everything, never to a grid silently filtered by nothing.
    rowFilter: isExamRowFilter(args.rowFilter) ? args.rowFilter : 'all',
    isAdmin,
    canEdit,
    scopedStoreCount: scopedIds.length,
    totalStoreCount: allIds.length,
    emptyScope: false,
  }
}

function deriveAppCell(
  def: ClientExamDef,
  employeeId: string,
  hasAppAccount: boolean,
  bestInQuarter: Map<string, { attempt: AttemptRow; count: number }>,
  latestBefore: Map<string, AttemptRow>,
): AppExamCell {
  if (!def.trainingExamId) return { state: 'no_app_exam' }
  const key = `${employeeId}:${def.trainingExamId}`
  const best = bestInQuarter.get(key)
  if (best) {
    const pct = best.attempt.score_pct ?? 0
    const total = Array.isArray(best.attempt.drawn_question_ids)
      ? best.attempt.drawn_question_ids.length
      : def.appQuestionCount ?? 0
    return {
      state: 'taken',
      scorePct: pct,
      passed: !!best.attempt.passed,
      // Raw n/N is not stored — it is the percentage of the drawn set, which is
      // exactly how the attempt was scored (lib/training/exam-scoring.ts).
      correct: total ? Math.round((pct / 100) * total) : 0,
      total,
      submittedAt: best.attempt.submitted_at,
      attempts: best.count,
    }
  }
  const prior = latestBefore.get(key)
  if (prior) {
    return {
      state: 'prior',
      periodKey: quarterKeyForDate(
        new Date(new Date(prior.submitted_at).getTime() + 8 * 3600 * 1000)
          .toISOString()
          .slice(0, 10),
      ),
      scorePct: prior.score_pct ?? 0,
      passed: !!prior.passed,
    }
  }
  return hasAppAccount ? { state: 'not_taken' } : { state: 'no_account' }
}
