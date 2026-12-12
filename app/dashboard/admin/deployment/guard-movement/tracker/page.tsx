import Link from 'next/link'
import { cn } from '@/lib/utils'
import { WIDE_PAGE } from '@/lib/ui/page-width'
import { createClient } from '@/lib/supabase/server'
import GuardMovementTabBarLive from '@/components/nav/GuardMovementTabBarLive'
import { TrackerNewItemsBanner } from './TrackerNewItemsBanner'
import type { Row } from '../GuardMovementSection'
import TrackerTabContent from './TrackerTabContent'
import { compareCell } from './sort'
import { bucketOutGuards, daysOverdue, daysUntil } from './bucket'
import { getCoverageForDetachments } from '@/lib/detachments/coverage'
import { movementCoverageFields } from '@/lib/movements/pool-coverage-row'
import { canActOnAutoFiledResignation, getAdminAccess, canEditSection, canViewSection } from '@/lib/admin-rbac/access'
import { getOpenAwolCasesForGuards, awolCaseHref, getAwolLastDutyDates } from '@/lib/awol/links'
import { selectInChunks, selectAllInChunks } from '@/lib/supabase/chunked-in'
import { loadOutGuards, OutGuardsLoadError, type OutGuardsData } from '@/lib/movements/tracker-data'
import OutGuardsLoadFailed from './OutGuardsLoadFailed'
import GuardMovementFilterControls from '@/components/movements/GuardMovementFilterControls'
import NewMovementButton from './NewMovementButton'
import { loadSupervisorContacts } from '@/lib/movements/supervisor-contacts'
import { contactDetachmentId } from '@/lib/movements/supervisor-site'
import { backfillPrefill } from './backfill'
import { TAP_MD } from '@/lib/ui/tap-target'
import { borrowedOverdueNotice } from '@/lib/movements/borrowed'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'

export const metadata = { title: 'Out Guards' }


export const dynamic = 'force-dynamic'

export default async function TrackerPage({
  searchParams,
}: {
  searchParams: Promise<{
    det?: string
    q?: string
  }>
}) {
  const { det, q = '' } = await searchParams
  const supabase = await createClient()
  const access = await getAdminAccess()
  const isSuperAdmin = access?.isSuperAdmin ?? false
  const canEdit = canEditSection(access, 'deployment')

  // ── 1–5. Shared Out-Guards loader ──────────────────────────────────────────
  // Population + overdue view + movement enrichment + out-since + Row assembly
  // moved to lib/movements/tracker-data.ts (shared with the admin-dashboard
  // Out-Guards card so both surfaces show the same numbers by construction).
  // userIdToName comes back too — section 9c uses it as a fallback name source
  // for nudgers.
  let loaded: OutGuardsData
  try {
    loaded = await loadOutGuards(supabase, { det })
  } catch (e) {
    // A failed read must never look like "no guards are out" (#2608). Anything else (incl. NEXT_REDIRECT) rethrows.
    if (!(e instanceof OutGuardsLoadError)) throw e
    console.error('[tracker] Out Guards load failed', { stage: e.stage }, e)
    return (
      <div className={cn(WIDE_PAGE, 'py-6 space-y-5')}>
        <GuardMovementTabBarLive today={getRequestTodayPHT()} />
        <h1 className="text-lg font-semibold text-gray-900">Out Guards</h1>
        <OutGuardsLoadFailed />
      </div>
    )
  }
  const { rows: allRows, overdueGuardIds, detachments, userIdToName } = loaded

  // ── 6. (retired) The "No record on file" view is now a group chip chosen client-side via ?group=
  //    (?missing=1 stays as an alias) — see TrackerTabContent. A pending report is not "missing" (#2608).
  const afterMissingFilter = allRows

  // ── 7. In-memory search on guard name / code ──────────────────────────────
  const needle = q.trim().toLowerCase()
  const filtered = needle
    ? afterMissingFilter.filter((r) =>
        r.guard_name.toLowerCase().includes(needle) ||
        r.guard_code.toLowerCase().includes(needle)
      )
    : afterMissingFilter

  // ── 8. Bucket into five Out-Guards sections ────────────────────────────────
  // Pure + unit-tested in ./bucket.test.ts. Precedence (first match wins):
  // discipline > noticeSent > overdue (AWOL Unverified) > returningToday > onLeave.
  const today = getRequestTodayPHT()
  const {
    returningToday: returningTodayRows,
    onLeave:        onLeaveRows,
    overdue:        overdueRows,
    noticeSent:     noticeSentRows,
    discipline:     disciplineRows,
  } = bucketOutGuards(filtered, overdueGuardIds, today)

  // Enrich the Overdue bucket: the compound "AWOL Unverified – From <leave>"
  // chip fires only for rows that got here via an overdue leave (an explicit
  // `awol_unverified` movement keeps its native chip), plus a server-computed
  // (PHT) days-overdue badge. Status-only rows have null expected_return so
  // daysOverdue() safely returns null (no-op).
  for (const r of overdueRows) {
    r.is_awol_unverified = overdueGuardIds.has(r.guard_id)
    r.days_overdue = daysOverdue(r.expected_return, today)
  }

  // Enrich the On Leave bucket with a forward-looking "Returns in Nd" badge.
  // Status-only rows have null expected_return → daysUntil() returns null (no-op).
  for (const r of onLeaveRows) {
    r.days_until_return = daysUntil(r.expected_return, today)
  }

  // Default ordering per group: on leave / returning today = soonest return first; every other group
  // (Needs action, notice sent, discipline) = longest out first (start date ascending). Null dates
  // sort last; ties break on guard name → id (id='' for status-only → stable, after name).
  const bySoonestReturn = (a: Row, b: Row) => {
    const primary = compareCell(a.expected_return, b.expected_return, 'date', 1)
    if (primary !== 0) return primary
    const byName = (a.guard_name ?? '').localeCompare(b.guard_name ?? '', 'en', { sensitivity: 'base' })
    if (byName !== 0) return byName
    return (a.id ?? '').localeCompare(b.id ?? '')
  }
  const startKey = (r: Row) => r.effective_date || r.out_since || null
  const byLongestOut = (a: Row, b: Row) => {
    const primary = compareCell(startKey(a), startKey(b), 'date', 1)
    if (primary !== 0) return primary
    const byName = (a.guard_name ?? '').localeCompare(b.guard_name ?? '', 'en', { sensitivity: 'base' })
    if (byName !== 0) return byName
    return (a.id ?? '').localeCompare(b.id ?? '')
  }
  overdueRows.sort(byLongestOut)
  noticeSentRows.sort(byLongestOut)
  disciplineRows.sort(byLongestOut)
  onLeaveRows.sort(bySoonestReturn)
  returningTodayRows.sort(bySoonestReturn)

  // ── 9. Row enrichments ─────────────────────────────────────────────────────
  // Coverage impact (9a), originating request (9b), open AWOL case (9b-ii),
  // nudge history (9c). All four run in parallel.
  //
  // Coverage + AWOL case apply to ALL displayed rows (status-only rows have
  // detachment_id + guard_id). Origin request + nudge are movement-id keyed —
  // .filter(Boolean) naturally excludes status-only rows whose id=''.
  const allDisplayed = [...returningTodayRows, ...onLeaveRows, ...overdueRows, ...noticeSentRows, ...disciplineRows]
  const detIds = [...new Set(allDisplayed.map((r) => r.detachment_id).filter(Boolean))] as string[]
  // The supervisor contact follows the guard's CURRENT detachment (can differ from the report's).
  const contactDetIds = [...new Set(allDisplayed.map(contactDetachmentId).filter(Boolean))] as string[]
  // Guard against empty-string ids (status-only rows have id='').
  const movementIds = allDisplayed.map((r) => r.id).filter(Boolean) as string[]
  const overdueMovementIds = overdueRows.map((r) => r.id).filter(Boolean) as string[]
  // The nudge read failed: the rows then say so instead of "Not yet nudged" (a false statement of absence).
  let nudgesFailed = false

  const [coverageByDet, reqByMovement, awolCaseMap, nudgeByMovement, awolLastDuty, supervisorLookup, overdueLoanCount] = await Promise.all([
    // 9a. Coverage today (IDOF authorized vs on-duty) + LIVE Relievers/MDDBDO
    //     for the home detachments in view. withRelievers adds the augmentation
    //     + reliever_ratio fetches to the same batched chunk loop (no N+1).
    getCoverageForDetachments(supabase, detIds, getRequestTodayPHT(), { withRelievers: true }),

    // 9b. Originating guard request (this movement was materialized from one).
    //     Movement-id keyed — status-only rows naturally skip (id='').
    (async () => {
      const map = new Map<string, { id: string; type: string }>()
      if (!movementIds.length) return map
      const reqs = await selectInChunks<{ id: string; request_type: string; materialized_movement_id: string | null }>(
        movementIds,
        (chunk) => (supabase as any)
          .from('guard_requests')
          .select('id, request_type, materialized_movement_id')
          .in('materialized_movement_id', chunk),
      )
      for (const q of reqs) {
        if (q.materialized_movement_id) map.set(q.materialized_movement_id, { id: q.id, type: q.request_type })
      }
      return map
    })(),

    // 9b-ii. Open AWOL case per guard — applies to ALL displayed rows so any
    //        guard with an open case shows the link regardless of bucket.
    //        getOpenAwolCasesForGuards already filters empty/null guard_ids.
    getOpenAwolCasesForGuards(supabase, allDisplayed.map((r) => r.guard_id).filter(Boolean)),

    // 9c. Nudge history — latest "Nudge supervisor" per overdue movement
    //     (+ nudger name). Movement-id keyed → status-only rows skip.
    (async () => {
      const latestByMovement = new Map<string, { at: string; byName: string | null; count: number }>()
      if (!overdueMovementIds.length) return latestByMovement
      const raw = new Map<string, { at: string; by: string | null }>()
      const countByMovement = new Map<string, number>()
      // Each movement's rows live in exactly one chunk and arrive newest-first (id breaks ties, so paging is
      // exact past 1,000 rows), so first-seen-per-movement keeps the latest nudge and the count is the true total.
      let nudges: { movement_id: string; nudged_at: string; nudged_by: string | null }[]
      try {
        nudges = await selectAllInChunks<{ movement_id: string; nudged_at: string; nudged_by: string | null }>(
          overdueMovementIds,
          (chunk) => (supabase as any)
            .from('overdue_supervisor_nudges')
            .select('id, movement_id, nudged_at, nudged_by')
            .in('movement_id', chunk)
            .order('nudged_at', { ascending: false }),
        )
      } catch (e) {
        console.error('[tracker] nudge history unavailable', e)
        nudgesFailed = true
        return latestByMovement
      }
      for (const n of nudges) {
        countByMovement.set(n.movement_id, (countByMovement.get(n.movement_id) ?? 0) + 1)
        if (!raw.has(n.movement_id)) raw.set(n.movement_id, { at: n.nudged_at, by: n.nudged_by ?? null })
      }
      const nudgerUids = [...new Set([...raw.values()].map((v) => v.by).filter(Boolean))] as string[]
      const nudgerName = new Map<string, string>()
      if (nudgerUids.length) {
        const emps = await selectInChunks<{ user_id: string | null; full_name: string | null }>(
          nudgerUids,
          (chunk) => (supabase as any).from('employees').select('user_id, full_name').in('user_id', chunk),
        )
        for (const e of emps) {
          if (e.user_id && e.full_name) nudgerName.set(e.user_id, e.full_name)
        }
      }
      for (const [movementId, n] of raw) {
        latestByMovement.set(movementId, { at: n.at, byName: n.by ? (nudgerName.get(n.by) ?? userIdToName.get(n.by) ?? null) : null, count: countByMovement.get(movementId) ?? 1 })
      }
      return latestByMovement
    })(),

    // 9d. Backfill evidence — latest AWOL-case last_duty_date per STATUS-ONLY
    //     guard (any case, open or closed). Feeds the "File missing record"
    //     effective-date prefill; movement-backed rows never need it.
    getAwolLastDutyDates(supabase, allDisplayed.filter((r) => r.is_status_only).map((r) => r.guard_id)),

    // 9e. The supervisor to call per detachment (Detachment Commander, else first other supervisor) + phone.
    loadSupervisorContacts(supabase, contactDetIds, canViewSection(access, 'human-resources')),

    // 9f. Overdue borrowed loans (same predicates as the Borrowed tab's "overdue" filter) for the header line.
    //     A failed count shows no line rather than a wrong one.
    (async () => {
      let q = (supabase as any)
        .from('guard_movement_reports')
        .select('id', { count: 'exact', head: true })
        .eq('movement_type', 'on_duty_borrowed')
        .eq('review_status', 'borrowed')
        .is('returned_at', null)
        .lt('expected_return', today)
      if (det) q = q.eq('borrowed_to_detachment_id', det)
      const { count, error } = await q
      if (error) {
        console.error('[tracker] overdue loans count failed')
        return 0
      }
      return (count ?? 0) as number
    })(),
  ])
  const loansNotice = borrowedOverdueNotice(overdueLoanCount, det ?? null)

  for (const r of allDisplayed) {
    // `coverage` carries only {authorized, onDuty}; the reliever payload lives on `r.relievers`.
    // Admin page: a sub shows its POOL's figures, labelled "Pool · {main}" (spec §6.2/§8). Matches the Queue page.
    Object.assign(r, movementCoverageFields(r.detachment_id ? coverageByDet.get(r.detachment_id) : undefined))
    const contactDet = contactDetachmentId(r)
    r.supervisor_contact = contactDet ? (supervisorLookup.contacts.get(contactDet) ?? null) : null
    r.supervisor_contact_unavailable = supervisorLookup.unavailable
    // Origin request + nudge are movement-id keyed; r.id='' for status-only → no-op.
    r.origin_request = r.id ? (reqByMovement.get(r.id) ?? null) : null
    const c = r.guard_id ? awolCaseMap.get(r.guard_id) : null
    r.open_awol_case = c
      ? { href: awolCaseHref(r.guard_id, { confirmedAt: c.confirmedAt, closedAt: null }), sequence: c.sequence }
      : null
    // Backfill prefill — status-only rows only (the "File missing record" path).
    if (r.is_status_only) {
      r.backfill = backfillPrefill(r.out_since ?? null, awolLastDuty.get(r.guard_id))
    }
  }
  for (const r of overdueRows) {
    r.last_nudge = r.id ? (nudgeByMovement.get(r.id) ?? null) : null
    r.nudge_unavailable = nudgesFailed
  }

  // Same predicate as the tab badge (bucket.ts), over the loaded population: the whole company, or just the
  // chosen detachment when ?det= is set (the header says which).
  const needAction = bucketOutGuards(allRows, overdueGuardIds, today).overdue.length

  return (
    <div className={cn(WIDE_PAGE, 'py-6 space-y-5')}>
      <GuardMovementTabBarLive today={today} />
      <TrackerNewItemsBanner />
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-xl md:text-2xl font-bold text-gray-900">Out Guards</h1>
          <p className="text-sm text-gray-600">
            {allRows.length} {allRows.length === 1 ? 'guard is' : 'guards are'} not on duty today{det ? ' at this detachment' : ''}. {needAction} {needAction === 1 ? 'needs' : 'need'} action.
          </p>
        </div>
        <a
          href="/dashboard/admin/clients/detachments?view=map&lens=workforce&preset=deployment"
          className={cn(TAP_MD, 'inline-flex items-center text-sm text-blue-700 hover:underline')}
        >
          See on workforce map
        </a>
      </div>

      {/* Filters — shared auto-applying search + type-ahead detachment picker (matches the Queue tab UX);
          "+ New movement" opens the existing quick-file modal (editors only). */}
      <GuardMovementFilterControls
        showSearch
        searchPlaceholder="Search name or code…"
        showDetachment
        detLabel="Detachment"
        extraSlots={canEdit ? <NewMovementButton detachments={detachments} /> : undefined}
      />

      {loansNotice && (
        <div role="status" className="rounded-md border border-amber-200 bg-amber-50 px-3 text-sm text-amber-900">
          <Link href={loansNotice.href} className={cn(TAP_MD, 'inline-flex items-center font-medium hover:underline')}>
            {loansNotice.text}
          </Link>
        </div>
      )}

      <TrackerTabContent
        returningTodayRows={returningTodayRows}
        onLeaveRows={onLeaveRows}
        overdueRows={overdueRows}
        noticeSentRows={noticeSentRows}
        disciplineRows={disciplineRows}
        detachments={detachments}
        isSuperAdmin={isSuperAdmin}
        canEdit={canEdit}
        canActOnAutoFiledResignation={canActOnAutoFiledResignation(access)}
        filtersActive={!!needle || !!det}
        today={today}
      />
    </div>
  )
}

