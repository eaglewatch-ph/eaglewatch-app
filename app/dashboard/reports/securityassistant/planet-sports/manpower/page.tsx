import Link from 'next/link'
import { Fragment } from 'react'
import { createClient } from '@/lib/supabase/server'
import { DETACHMENT_OPEN_COLUMNS } from '@/lib/detachments/open-columns'
import { requireSaOrAdminPage } from '@/lib/auth'
import GuardSlotCell from '@/app/dashboard/admin/master-lists/_shared/GuardSlotCell'
import { relieverPlace } from '@/app/dashboard/admin/master-lists/_shared/reliever-place'
import { UndoRedoProvider, UndoRedoToolbar } from '@/app/dashboard/admin/master-lists/_shared/UndoRedoProvider'
import { loadGuardOptions } from '@/app/dashboard/admin/master-lists/_shared/guard-options-loader'
import { loadManpowerPhones, withSlotPhones, withTempOutPhones } from '@/lib/manpower/guard-phones'
import { guardNameLabel } from '@/lib/manpower/guard-name'
import UnlinkedSlotsBanner from '@/app/dashboard/admin/master-lists/_shared/UnlinkedSlotsBanner'
import { DutyDsCell, DutyHoursDisplay, DutyHoursBadge } from '@/app/dashboard/admin/master-lists/stores/DutyCells'
import { ReconciledChip, InSyncChip, SinglePostBadge } from '@/app/dashboard/admin/master-lists/stores/ReconciledChip'
import { BulkResolveDriftBanner } from '@/app/dashboard/admin/master-lists/stores/BulkResolveDrift'
import { countLedgerForStore, idofCoversStore, requiredGuardsForDate, hasLiveRequirement, expectedShiftWindows, idofRowsForShift, collectDriftingStores, driftSummary, shiftHasPost } from '@/app/dashboard/admin/master-lists/stores/duty-utils'
import { getAdminAccess, canEditSection, canViewSection } from '@/lib/admin-rbac/access'
import { getManpowerEditableDetachmentIds } from '@/lib/dtr-scope'
import TempOutSection from '@/app/dashboard/admin/master-lists/stores/TempOutSection'
import PlanetSportsTabBar from '@/components/nav/PlanetSportsTabBar'
import {
  ManpowerCollapseProvider,
  CollapsibleSA,
  ExpandCollapseAllButton,
} from '@/components/reports/ManpowerCollapse'
import StoreHashJump from '@/components/reports/StoreHashJump'
import HistoryButtonClient from '@/app/dashboard/admin/master-lists/stores/_HistoryButton'
import { DETACHMENT_ACTIVE_STATUSES } from '@/lib/detachment-statuses'
import type { Detachment, IdofEntry } from '@/types/master-lists'
import { selectAllInChunks } from '@/lib/supabase/chunked-in'
import { TAP_ALWAYS, TAP_MD } from '@/lib/ui/tap-target'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import { loadStoreGroups, emptySnapshot } from '@/lib/store-groups/snapshot'
import { resolveCanEditGroups } from '@/lib/store-groups/server'
import { groupForManpower, summarizeGroups, groupAnchorOwners, groupAnchorId } from '@/lib/store-groups/grouping'
import { UNGROUPED_LABEL } from '@/lib/store-groups/label'
import GroupHeaderLabel from '@/components/store-groups/GroupHeaderLabel'
import GroupsStrip, { GroupsUnavailableNotice } from '@/components/store-groups/GroupsStrip'
import MoveToGroupButton from '@/components/store-groups/MoveToGroupButton'
import GroupHistoryButton from '@/components/store-groups/GroupHistoryButton'
import type { StoreGroupSnapshot } from '@/lib/store-groups/types'
import { requireSectionViewPage } from '@/lib/admin-rbac/require'

export const metadata = { title: 'Planet Sports Manpower' }


type Branch = Detachment & { clients: { name: string } | null; drift_reconciled_at?: string | null; drift_reconciled_by?: string | null }

interface Slot {
  detachment_id: string
  slot_number: number
  guard_name: string | null
  guard_phone: string | null
  employee_id: string | null
}


function StatCard({ label, value, color }: { label: string; value: string | number; color: string }) {
  return (
    <div className={`rounded-xl border p-4 ${color}`}>
      <p className="text-2xl font-bold">{value}</p>
      <p className="text-xs font-medium mt-0.5 opacity-80">{label}</p>
    </div>
  )
}

function HistoryButton({ detachmentId, branchName }: { detachmentId: string; branchName: string }) {
  return <HistoryButtonClient detachmentId={detachmentId} branchName={branchName} />
}

export default async function PlanetSportsManpowerPage() {
  await requireSectionViewPage('reports-sa')
  const access = await requireSaOrAdminPage()
  const supabase = await createClient()

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const supaAny = supabase as any

  // Phase 1 — independent fetches in parallel. The Planet Sports client id
  // is no longer fetched separately; instead we filter detachments via the
  // embedded client name (`clients!inner(name)` + `clients.name = Planet
  // Sports`), collapsing 2 round-trips into 1.
  const [
    { data: branchesData },
    { data: allSlots },
    { data: tempOutData },
    { data: saAssignmentsData },
    phoneLoad,
  ] = await Promise.all([
    supaAny.from('detachments').select(`${DETACHMENT_OPEN_COLUMNS}, clients!inner(name)`).eq('clients.name', 'Planet Sports')
      .order('store_group', { ascending: true, nullsFirst: false }).order('name', { ascending: true }),
    // Phone columns are closed to the session client: names here, phones merged from the gated RPCs.
    supaAny.from('branch_guard_slots').select('detachment_id, slot_number, guard_name, employee_id'),
    supaAny.from('temp_out_guards')
      .select('id, detachment_id, guard_name, employee_id, reason, created_at, start_date, end_date, detachments(name)')
      .order('created_at', { ascending: false }),
    supaAny.from('detachment_supervisors').select('detachment_id, employee_id').eq('position', 'Security Assistant'),
    loadManpowerPhones(supabase),
  ])
  // A failed phone read shows phones as unavailable (the edit forms keep the stored phone); it never hides the page.
  const phonesFailed = phoneLoad.failed
  if (phonesFailed) console.error('[manpower] guard phone numbers unavailable')
  // Filled = the slot ROW exists (set_guard_slot deletes the row on clear): the rollup, GuardSlotCell and the Stores page apply the same rule.
  // Never a name-or-phone test: an SA of another client gets no phone (#2448), and that must not make a phone-only slot look vacant.
  const isOccupied = (s: Slot | null | undefined) => !!s

  const saAssignmentIds = Array.from(new Set(
    ((saAssignmentsData ?? []) as { employee_id: string }[]).map((r) => r.employee_id),
  ))
  const allDetachmentIds = ((branchesData ?? []) as unknown as Branch[]).map((b) => b.id)

  // Phase 2 — saEmployees needs saAssignmentIds; idofs needs allDetachmentIds.
  // They don't depend on each other, so run in parallel.
  // `allDetachmentIds` is the Planet Sports branch list (82) — already past
  // the ~50-id point where the query string starts risking truncation, so the
  // IDOF read chunks its `.in()` filter. See the McDo manpower page.
  const [{ data: saEmployeesData }, idofs] = await Promise.all([
    saAssignmentIds.length
      ? supabase.from('employees').select('id, full_name').in('id', saAssignmentIds)
      : Promise.resolve({ data: [] as { id: string; full_name: string | null }[] }),
    selectAllInChunks<IdofEntry>(allDetachmentIds, (chunk) =>
      supabase.from('idof_entries').select('*').in('detachment_id', chunk)),
  ])

  const adminAccess = access.isAdmin ? await getAdminAccess() : null
  // getSlotHistory needs Master Lists VIEW (admins narrowed by classification; SAs pass through), the same
  // rule as GroupHistoryButton above: a History button that would only error is not rendered.
  const canViewHistory = !access.isAdmin || canViewSection(adminAccess, 'master-lists')
  const canMatchIdof = access.isAdmin && canEditSection(adminAccess, 'clients')
  const editableIds = access.isAdmin ? null : await getManpowerEditableDetachmentIds(supabase, access.userId, false)
  const canEditWindowFor = (id: string) => access.isAdmin || !!editableIds?.includes(id)
  // A third, separate axis from canMatchIdof (IDOF rewrite) and
  // canEditWindowFor (SA scope) — gates the slot / temp-out / duty-cell
  // controls. The group controls are gated separately by canEditGroups.
  // Mixed form: this page admits SAs, who carry no classification and must
  // be unaffected.
  const canEditMasterLists = !access.isAdmin || canEditSection(adminAccess, 'master-lists')

  const idofsByBranch = new Map<string, IdofEntry[]>()
  for (const e of idofs) {
    if (!idofsByBranch.has(e.detachment_id)) idofsByBranch.set(e.detachment_id, [])
    idofsByBranch.get(e.detachment_id)!.push(e)
  }
  // The count ledger: the store's IDOF rows plus the saved-count stand-in for an active store no permanent IDOF covers
  // (CLAUDE.md invariant #3). Membership, "has a post" and required use it; windows, drift and the IDOF row lists keep the
  // REAL rows (bIdofs). (a) the IDOF read above has no date filter, so idofCoversStore(rows) is the whole-store answer.
  const countLedgerFor = (b: Branch) => {
    const rows = idofsByBranch.get(b.id) ?? []
    return countLedgerForStore(rows, { id: b.id, ds_count: b.ds_count, ns_count: b.ns_count, status: b.status, start_date: b.start_date }, idofCoversStore(rows))
  }
  // Manpower forecasts only ACTIVE stores that still carry a NET authorized
  // requirement. Two traps this closes: a `terminated` store is never a
  // forecast target; and an IDOF reduction is filed as a new `decrease` row
  // (not a delete), so a store can hold IDOF rows that net to zero —
  // `hasLiveRequirement` nets the ledger rather than just checking a row
  // exists. Mirrors the sound-off tab so the two stay consistent.
  const today = getRequestTodayPHT()
  const activeStatuses = new Set<string>(DETACHMENT_ACTIVE_STATUSES)
  const branches = ((branchesData ?? []) as unknown as Branch[])
    .filter((b) =>
      activeStatuses.has(b.status) &&
      hasLiveRequirement(countLedgerFor(b), today))

  // Bulk "Resolve all drift" — admin-only. Planet Sports has no NS column,
  // so only consider the day shift (matches the rendered DS-only table).
  const driftingStores = canMatchIdof ? collectDriftingStores(branches, idofsByBranch, { shifts: ['ds'], date: today }) : []

  // Resolve the "reconciled by" names once (batched) for the row chips' tooltip.
  const reconciledByIds = Array.from(
    new Set(branches.map((b) => (b as Branch).drift_reconciled_by).filter((v): v is string => !!v)),
  )
  const reconciledByName = new Map<string, string>()
  if (reconciledByIds.length) {
    const { data: rbProfs } = await supabase.from('profiles').select('id, full_name').in('id', reconciledByIds)
    for (const p of (rbProfs ?? []) as { id: string; full_name: string | null }[]) {
      reconciledByName.set(p.id, p.full_name ?? 'Unknown user')
    }
  }

  const slots = withSlotPhones((allSlots ?? []) as unknown as Omit<Slot, 'guard_phone'>[], phoneLoad.slotPhones) as Slot[]
  const saOptions = (saEmployeesData ?? []) as { id: string; full_name: string | null }[]

  const slotsByBranch = new Map<string, Map<number, Slot>>()
  for (const s of slots) {
    if (!slotsByBranch.has(s.detachment_id)) slotsByBranch.set(s.detachment_id, new Map())
    slotsByBranch.get(s.detachment_id)!.set(s.slot_number, s)
  }

  const psBranchIds = new Set(branches.map((b) => b.id))
  const tempOutRows = withTempOutPhones((tempOutData ?? []) as unknown as {
    id: string; detachment_id: string | null; guard_name: string | null
    employee_id: string | null
    reason: string | null; start_date: string | null; end_date: string | null; detachments: { name: string } | null
  }[], phoneLoad.tempOutPhones)
    .filter((r) => r.detachment_id == null || psBranchIds.has(r.detachment_id))
    .map((r) => ({ ...r, branch_name: r.detachments?.name ?? null }))

  const allStoreOptions = branches.map((b) => ({
    id: b.id, name: b.name, sa_name_raw: b.sa_name_raw,
  }))

  const saNameById = new Map(saOptions.map((s) => [s.id, s.full_name ?? 'Unknown SA']))

  // Stored numbers are gapless and identical on every surface (spec §3), so the
  // page shows them as-is: no on-screen renumbering. Group, status and SA key all
  // come from ONE snapshot (load_store_groups) so labels and membership agree.
  const clientId: string | null =
    ((branchesData ?? []) as Array<{ client_id: string | null }>).find((b) => b.client_id)?.client_id ?? null
  // A loader failure must not take the page down: log it and fall back to an empty
  // snapshot with the edit controls hidden (the numbers would be unreliable to edit against).
  const [loadedSnapshot, canEditResolved] = await Promise.all([
    clientId
      ? loadStoreGroups(supabase, clientId).catch((e: unknown): StoreGroupSnapshot | null => {
          console.error('[manpower] load_store_groups failed; showing ungrouped, read-only', e)
          return null
        })
      : Promise.resolve(emptySnapshot()),
    resolveCanEditGroups(supabase, { isAdmin: access.isAdmin, isSa: access.isSa, adminAccess, clientId }),
  ])
  const groupSnapshot = loadedSnapshot ?? emptySnapshot()
  const canEditGroups = loadedSnapshot !== null && canEditResolved
  const saList = groupForManpower(branches, groupSnapshot, saNameById, 'No SA Assigned')

  // Numbers only for guards of the clients this caller may edit (#2448); the admin tier gets all.
  const { options: guardOptions, pickerPhonesFailed, rosterFailed } = await loadGuardOptions(supabase)


  const totalBranches = branches.length
  // Required headcount follows the per-store rule (CLAUDE.md invariant #3): the IDOF ledger when a permanent IDOF
  // covers the store, else its saved ds_count/ns_count plus the live temporary delta (the count ledger).
  const requiredByBranch = new Map<string, number>()
  for (const b of branches) {
    // Effective requirement (permanent + temporary, jointly clamped) — an
    // approved augmentation needs guards too, and a temporary reduction frees
    // them (owner decision 2026-09-24). The IDOF read is unfiltered by post_type.
    const required = requiredGuardsForDate(countLedgerFor(b), today)
    requiredByBranch.set(b.id, required)
  }
  const totalRequired = branches.reduce((sum, b) => sum + (requiredByBranch.get(b.id) ?? 0), 0)
  let vacantLineGuards = 0
  for (const b of branches) {
    const required = requiredByBranch.get(b.id) ?? 0
    const bSlots = slotsByBranch.get(b.id) ?? new Map()
    const filled = [1, 2, 3, 4].filter((n) => { const s = bSlots.get(n); return isOccupied(s) }).length
    vacantLineGuards += Math.max(0, required - filled)
  }
  // One reliever per displayed group AND per SA's Ungrouped bucket, exactly as
  // before (D1); slim hidden-group rows carry none and are not counted (§7.2).
  const isVacantReliever = (first: { id: string }) => {
    const s = slotsByBranch.get(first.id)?.get(5)
    return !isOccupied(s)
  }
  // The strip and "Total Lacking" take the vacancy count from the same summary, so they cannot disagree.
  const groupsSummary = summarizeGroups(saList, isVacantReliever)
  const vacantRelievers = groupsSummary.vacantRelievers
  // Deploy window: one number can head two SAs. Only the first SA's header carries the DOM id (the chip
  // jumps to it), so ids stay unique; see groupAnchorOwners.
  const anchorOwners = groupAnchorOwners(saList)
  // store -> owning SA section, for StoreHashJump (a #store-<id> link has to open the section and pick the card or the row)
  const ownerByStore: Record<string, string> = Object.fromEntries(
    saList.flatMap((sa) => sa.buckets.flatMap((bk) => (bk.kind === 'hidden' ? [] : bk.branches.map((b): [string, string] => [b.id, sa.saKey])))),
  )
  const vacancies = vacantLineGuards + vacantRelievers
  const tempOutCount = tempOutRows.length

  // Unlinked-name count, scoped to exactly what this page renders: the
  // active/live-requirement Planet Sports branches (`psBranchIds`, already
  // filtered to this client via the `clients.name = 'Planet Sports'` query),
  // intersected with the viewer's editable scope (null for admins = all).
  const scopedDetIds = editableIds == null ? null : new Set(editableIds)
  const unlinkedInScope = slots.filter((s) =>
    !s.employee_id &&
    psBranchIds.has(s.detachment_id) &&
    (scopedDetIds == null || scopedDetIds.has(s.detachment_id))
  ).length

  return (
    <div className="max-w-full">
      <PlanetSportsTabBar />
      <div className="px-4 py-4 md:px-6 md:py-6 space-y-5">
        <div className="flex items-start justify-between">
          <div>
            <h1 className="text-xl font-bold text-gray-900">Manpower</h1>
            <p className="text-sm text-gray-500 mt-0.5">Branch manpower and deployment monitoring.</p>
          </div>
          <div className="flex flex-wrap items-center justify-end gap-2">
            {/* Group change history (admins with master-lists view only; a Sheet, so the read-only fieldset never reaches it). */}
            {access.isAdmin && clientId && canViewSection(adminAccess, 'master-lists') ? <GroupHistoryButton clientId={clientId} /> : null}
            {/* A branch is a detachment, so this opens Add Detachment with the client preselected. That page is guarded by
                the CLIENTS section; adminAccess is null for an SA, who cannot open it. */}
            {canEditSection(adminAccess, 'clients') && clientId && (
              <Link href={`/dashboard/admin/clients/detachments/new?client_id=${clientId}`}
                className={`inline-flex items-center bg-blue-600 hover:bg-blue-700 text-white text-sm font-medium px-4 py-2 rounded-lg transition-colors ${TAP_ALWAYS}`}>
                + Add Branch
              </Link>
            )}
          </div>
        </div>

        <UnlinkedSlotsBanner count={unlinkedInScope} />

        {loadedSnapshot === null && <GroupsUnavailableNotice />}
        {rosterFailed && (
          <p role="status" className="rounded-xl border border-warning-border bg-warning-surface px-4 py-3 text-sm font-semibold text-warning-fg-strong">
            Some data could not be loaded right now and is shown empty or incomplete: guard list (the guard search may miss people). Reload the page to retry.
          </p>
        )}
        {pickerPhonesFailed && (
          <p role="status" className="rounded-xl border border-warning-border bg-warning-surface px-4 py-3 text-sm font-semibold text-warning-fg-strong">
            Phone matching is unavailable right now: pick guards by name. Reload the page to retry.
          </p>
        )}

        <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
          <StatCard label="Total Branches" value={totalBranches} color="bg-blue-50 border-blue-200 text-blue-900" />
          <StatCard label="Total Required Guards" value={totalRequired} color="bg-green-50 border-green-200 text-green-900" />
          <StatCard label="Total Lacking" value={vacancies} color={vacancies > 0 ? 'bg-red-50 border-red-200 text-red-900' : 'bg-gray-50 border-gray-200 text-gray-800'} />
          <StatCard label="Temporary Out" value={tempOutCount} color={tempOutCount > 0 ? 'bg-amber-50 border-amber-200 text-amber-900' : 'bg-gray-50 border-gray-200 text-gray-800'} />
        </div>

        {canMatchIdof && driftingStores.length > 0 && (
          <BulkResolveDriftBanner stores={driftingStores} clientLabel="Planet Sports" />
        )}

        <UndoRedoProvider>
          <ManpowerCollapseProvider allSaKeys={saList.map((sa) => sa.saKey)}>
            <StoreHashJump ownerByStore={ownerByStore} />
            <div className="flex items-center gap-2">
              {/* Undo/Redo replays saveSlot/moveSlot — a master-lists write — so it's
                  gated with the rest; Expand/Collapse is pure UI state and stays live. */}
              <fieldset disabled={!canEditMasterLists} className="contents">
                <UndoRedoToolbar />
              </fieldset>
              <ExpandCollapseAllButton />
            </div>

            {branches.length === 0 && (
              <p className="text-center text-gray-400 py-10">No Planet Sports branches yet.</p>
            )}

            {/* A disabled fieldset reaches the controls in place, never a portalled pop-up:
                for the GuardSlotCell and DutyDsCell/DutyNsCell editors it reaches the
                trigger only, and an open editor is gated by its canEdit prop.
                MoveToGroupButton is portalled too and is rendered only with canEditGroups.
                `contents` keeps the layout untouched. The SA lists take the gate through
                CollapsibleSA's `readOnly`, which wraps only the SA's body: a fieldset
                around the lists would disable the SA headers too, leaving "Expand all" as
                the only way to open an SA. DutyHoursDisplay/DutyHoursBadge's
                ResolveDriftPopover is gated by the explicit canEditMasterLists prop. */}

            {/* ── MOBILE CARD VIEW ── */}
            <div className="md:hidden space-y-4">
              {loadedSnapshot !== null && <GroupsStrip summary={groupsSummary} anchorSuffix="-m" />}
              {saList.map((sa) => {
                const branchCount = sa.buckets.reduce((n, bk) => n + (bk.kind === 'hidden' ? 0 : bk.branches.length), 0)
                return (
                  <CollapsibleSA key={sa.saKey} saKey={sa.saKey} saName={sa.saLabel} branchCount={branchCount} variant="mobile" readOnly={!canEditMasterLists}>
                    <div className="space-y-3">
                      {sa.buckets.map((bucket) => {
                        if (bucket.kind === 'hidden') {
                          return (
                            <div key={`hidden-${bucket.ref.storeGroup}`} id={groupAnchorId(anchorOwners, sa.saKey, bucket.ref.storeGroup, '-m')} className="scroll-mt-24 rounded-lg border border-blue-200 bg-blue-50 px-3 py-1.5 flex flex-wrap items-center gap-2">
                              <GroupHeaderLabel group={bucket.ref} canEdit={canEditGroups} variant="mobile" tone="light" />
                              <span className="text-xs text-blue-800">— no branches need guards today</span>
                            </div>
                          )
                        }
                        const branchList = bucket.branches
                        const firstBranch = branchList[0]
                        const relieverSlot = firstBranch ? (slotsByBranch.get(firstBranch.id)?.get(5) ?? null) : null
                        const currentGroup = bucket.kind === 'group' ? bucket.ref.storeGroup : null
                        return (
                          <div key={bucket.kind === 'group' ? `g-${bucket.ref.storeGroup}` : 'ungrouped'} id={bucket.kind === 'group' ? groupAnchorId(anchorOwners, sa.saKey, bucket.ref.storeGroup, '-m') : undefined} className="scroll-mt-24 space-y-2">
                            <div className="rounded-lg px-3 py-2 flex items-center justify-between gap-2" style={{ backgroundColor: '#1D4ED8' }}>
                              {bucket.kind === 'group'
                                ? <GroupHeaderLabel group={bucket.ref} canEdit={canEditGroups} variant="mobile" />
                                : <span className="text-xs font-bold text-white uppercase tracking-widest">{UNGROUPED_LABEL}</span>}
                              {isOccupied(relieverSlot) ? (
                                <span className="text-xs font-semibold bg-green-500/20 text-green-100 border border-green-400/30 rounded-full px-2 py-0.5">
                                  Reliever: {guardNameLabel(relieverSlot?.guard_name)}
                                </span>
                              ) : (
                                <span className="text-xs font-semibold bg-red-500/25 text-red-100 border border-red-400/30 rounded-full px-2 py-0.5">
                                  Reliever: Vacant
                                </span>
                              )}
                            </div>
                            {firstBranch && (
                              <div className="rounded-lg border border-cyan-200 overflow-hidden">
                                <div className="px-3 py-1.5 text-xs font-semibold uppercase tracking-wider" style={{ backgroundColor: '#0E4F6B', color: 'white' }}>
                                  Group Reliever
                                </div>
                                <div className="p-2">
                                  <GuardSlotCell
                                    detachmentId={firstBranch.id} slotNumber={5}
                                    canEdit={canEditMasterLists} canMoveToReliever
                                    guardName={relieverSlot?.guard_name ?? null} guardPhone={relieverSlot?.guard_phone ?? null} slotExists={!!relieverSlot}
                                    employeeId={relieverSlot?.employee_id ?? null} isReliever={true}
                                    guardOptions={guardOptions} mode="tile" phonesFailed={phonesFailed}
                                  />
                                </div>
                              </div>
                            )}
                            {branchList.map((b) => {
                              const bIdofs = idofsByBranch.get(b.id) ?? []
                              const win = expectedShiftWindows(b, bIdofs, { date: today })
                              const dsHasPost = shiftHasPost(countLedgerFor(b), 'ds', today)
                              const dsRows = idofRowsForShift(bIdofs, 'ds', today).map((e) => ({ id: e.id, idofNumber: e.idof_number ?? null, currentHours: Number(e.hours_per_day) }))
                              const canEditWin = canEditWindowFor(b.id)
                              const bSlots = slotsByBranch.get(b.id) ?? new Map()
                              const place = relieverPlace(b.id, branchList, bSlots.get(5))
                              const required = requiredByBranch.get(b.id) ?? 0
                              const filled = [1, 2, 3, 4].filter((n) => { const s = bSlots.get(n); return isOccupied(s) }).length
                              const vacant = required - filled
                              return (
                                <div key={b.id} id={`store-${b.id}-m`} className="scroll-mt-24 bg-white rounded-xl border border-gray-200 shadow-sm overflow-hidden">
                                  <div className="px-3 py-2.5 border-b border-gray-100 flex items-center justify-between gap-2">
                                    <div className="min-w-0">
                                      <Link href={`/dashboard/admin/clients/detachments/${b.id}`}
                                        className={`font-semibold text-blue-700 hover:underline text-sm truncate flex items-center ${TAP_MD}`}>
                                        {b.name}
                                      </Link>
                                      {b.status === 'single_post' && (
                                        <div className="mt-0.5"><SinglePostBadge shift={dsHasPost ? 'DS' : 'NS'} /></div>
                                      )}
                                      {b.city && <p className="text-xs text-gray-400 mt-0.5">{b.city}</p>}
                                      {place.savedHere && (
                                        <div className="mt-1">
                                          <GuardSlotCell mark mode="tile" detachmentId={b.id} slotNumber={5} isReliever={false}
                                            guardName={place.savedHere.guard_name} guardPhone={place.savedHere.guard_phone} slotExists
                                            employeeId={place.savedHere.employee_id} guardOptions={guardOptions} phonesFailed={phonesFailed}
                                            canEdit={canEditMasterLists} canMoveToReliever={false}
                                          />
                                        </div>
                                      )}
                                      {canEditGroups && (
                                        <div className="mt-1">
                                          <MoveToGroupButton detachmentId={b.id} currentGroup={currentGroup} targets={sa.targets} triggerLabel="Assign" title="Assign group" />
                                        </div>
                                      )}
                                    </div>
                                    <div className="flex items-center gap-1.5 shrink-0">
                                      {canViewHistory && <HistoryButton detachmentId={b.id} branchName={b.name} />}
                                      {b.drift_reconciled_at
                                        ? <ReconciledChip at={b.drift_reconciled_at} by={reconciledByName.get(b.drift_reconciled_by ?? '') ?? null} />
                                        : driftSummary(b, bIdofs, { date: today }).inSync ? <InSyncChip /> : null}
                                      {required > 0 && (
                                        <span className={`text-xs font-bold px-1.5 py-0.5 rounded-full ${vacant > 0 ? 'bg-red-100 text-red-700' : 'bg-green-100 text-green-700'}`}>
                                          {filled}/{required}
                                        </span>
                                      )}
                                    </div>
                                  </div>
                                  <div className="px-3 py-2 flex items-center gap-4 text-xs border-b border-gray-100">
                                    <div className="flex items-center gap-1.5">
                                      <span className="font-medium text-gray-500 w-7">DS</span>
                                      <span className={`font-mono ${dsHasPost ? 'text-gray-800' : 'text-gray-400'}`}>{dsHasPost ? win.ds.rangeLabel : '—'}</span>
                                      <DutyHoursBadge hours={dsHasPost ? win.ds.hours : 0} idofRates={win.ds.idofRates} source={win.ds.source}
                                        canMatchIdof={canMatchIdof} canEditWindow={canEditWin} canEditMasterLists={canEditMasterLists}
                                        resolve={{ detachmentId: b.id, detachmentName: b.name, shift: 'ds', windowStart: b.duty_ds_start, windowHours: win.ds.hours, idofHours: win.ds.idofHours ?? 0, idofRates: win.ds.idofRates, idofRows: dsRows }} />
                                    </div>
                                    <div className="flex items-center gap-1.5 ml-auto">
                                      <span className="font-medium text-gray-500 text-xs">Augment</span>
                                      <GuardSlotCell
                                        detachmentId={b.id} slotNumber={6}
                                        canEdit={canEditMasterLists} canMoveToReliever={place.canMoveToReliever}
                                        guardName={bSlots.get(6)?.guard_name ?? null}
                                        guardPhone={bSlots.get(6)?.guard_phone ?? null} slotExists={!!bSlots.get(6)}
                                        employeeId={bSlots.get(6)?.employee_id ?? null}
                                        isReliever={false} guardOptions={guardOptions} mode="tile" phonesFailed={phonesFailed}
                                      />
                                    </div>
                                  </div>
                                  <div className="p-2 grid grid-cols-2 gap-1.5">
                                    {[1, 2, 3, 4].map((n) => {
                                      const s = bSlots.get(n)
                                      return (
                                        <div key={n} className="space-y-0.5">
                                          <p className="text-xs text-gray-400 font-medium text-center">Slot {n}</p>
                                          <GuardSlotCell
                                            detachmentId={b.id} slotNumber={n}
                                            canEdit={canEditMasterLists} canMoveToReliever={place.canMoveToReliever}
                                            guardName={s?.guard_name ?? null} guardPhone={s?.guard_phone ?? null} slotExists={!!s}
                                            employeeId={s?.employee_id ?? null} isReliever={false}
                                            guardOptions={guardOptions} mode="tile" phonesFailed={phonesFailed}
                                          />
                                        </div>
                                      )
                                    })}
                                  </div>
                                </div>
                              )
                            })}
                          </div>
                        )
                      })}
                    </div>
                  </CollapsibleSA>
                )
              })}
            </div>

            {/* ── DESKTOP TABLE VIEW ── */}
            <div className="hidden md:block space-y-4">
              {loadedSnapshot !== null && <GroupsStrip summary={groupsSummary} anchorSuffix="" />}
              {saList.map((sa) => {
                const branchCount = sa.buckets.reduce((n, bk) => n + (bk.kind === 'hidden' ? 0 : bk.branches.length), 0)
                return (
                  <CollapsibleSA key={sa.saKey} saKey={sa.saKey} saName={sa.saLabel} branchCount={branchCount} variant="desktop" readOnly={!canEditMasterLists}>
                    <div className="bg-white rounded-xl border border-gray-200 overflow-auto max-h-[70dvh] shadow-sm">
                      <table className="w-full text-sm text-gray-900 border-collapse">
                        <thead className="sticky top-0 z-20">
                          <tr style={{ backgroundColor: '#0F172A' }} className="text-white">
                            <th className="px-3 py-3 text-left text-xs font-bold uppercase tracking-widest border border-white/10 min-w-[160px]">Branch</th>
                            <th className="px-3 py-3 text-center text-xs font-bold uppercase tracking-widest border border-white/10 min-w-[120px]">DS (Day Shift)</th>
                            <th className="px-3 py-3 text-center text-xs font-bold uppercase tracking-widest border border-white/10 w-16">DS Hrs</th>
                            <th className="px-3 py-3 text-center text-xs font-bold uppercase tracking-widest border border-white/10 min-w-[130px]">1</th>
                            <th className="px-3 py-3 text-center text-xs font-bold uppercase tracking-widest border border-white/10 min-w-[130px]">2</th>
                            <th className="px-3 py-3 text-center text-xs font-bold uppercase tracking-widest border border-white/10 min-w-[130px]">3</th>
                            <th className="px-3 py-3 text-center text-xs font-bold uppercase tracking-widest border border-white/10 min-w-[130px]">4</th>
                            <th className="px-3 py-3 text-center text-xs font-bold uppercase tracking-widest border border-white/10 w-20">Augment</th>
                            <th className="px-3 py-3 text-center text-xs font-bold uppercase tracking-widest border border-white/10 min-w-[150px]" style={{ backgroundColor: '#0E4F6B' }}>
                              Group Reliever
                            </th>
                          </tr>
                        </thead>
                        <tbody>
                          {sa.buckets.map((bucket) => {
                            if (bucket.kind === 'hidden') {
                              return (
                                <tr key={`hidden-${bucket.ref.storeGroup}`} id={groupAnchorId(anchorOwners, sa.saKey, bucket.ref.storeGroup, '')} className="scroll-mt-24 bg-blue-50">
                                  <td colSpan={9} className="px-4 py-1.5">
                                    <span className="inline-flex flex-wrap items-center gap-2">
                                      <GroupHeaderLabel group={bucket.ref} canEdit={canEditGroups} variant="desktop" tone="light" />
                                      <span className="text-xs text-blue-800">— no branches need guards today</span>
                                    </span>
                                  </td>
                                </tr>
                              )
                            }
                            const branchList = bucket.branches
                            const firstBranch = branchList[0]
                            const relieverSlot = firstBranch ? (slotsByBranch.get(firstBranch.id)?.get(5) ?? null) : null
                            const currentGroup = bucket.kind === 'group' ? bucket.ref.storeGroup : null
                            return (
                              <Fragment key={bucket.kind === 'group' ? `g-${bucket.ref.storeGroup}` : 'ungrouped'}>
                                <tr id={bucket.kind === 'group' ? groupAnchorId(anchorOwners, sa.saKey, bucket.ref.storeGroup, '') : undefined} className="scroll-mt-24" style={{ backgroundColor: '#1D4ED8' }}>
                                  <td colSpan={9} className="px-4 py-2">
                                    <div className="flex items-center gap-3">
                                      {bucket.kind === 'group'
                                        ? <GroupHeaderLabel group={bucket.ref} canEdit={canEditGroups} variant="desktop" />
                                        : <span className="text-xs font-bold text-white uppercase tracking-widest">{UNGROUPED_LABEL}</span>}
                                      {isOccupied(relieverSlot) ? (
                                        <span className="text-xs font-semibold bg-green-500/20 text-green-100 border border-green-400/30 rounded-full px-2 py-0.5">
                                          Reliever: {guardNameLabel(relieverSlot?.guard_name)}
                                        </span>
                                      ) : (
                                        <span className="text-xs font-semibold bg-red-500/25 text-red-100 border border-red-400/30 rounded-full px-2 py-0.5">
                                          Reliever: Vacant
                                        </span>
                                      )}
                                    </div>
                                  </td>
                                </tr>
                                {branchList.map((b, idx) => {
                                  const bIdofs = idofsByBranch.get(b.id) ?? []
                                  const win = expectedShiftWindows(b, bIdofs, { date: today })
                                  const dsHasPost = shiftHasPost(countLedgerFor(b), 'ds', today)
                                  const dsRows = idofRowsForShift(bIdofs, 'ds', today).map((e) => ({ id: e.id, idofNumber: e.idof_number ?? null, currentHours: Number(e.hours_per_day) }))
                                  const canEditWin = canEditWindowFor(b.id)
                                  const bSlots = slotsByBranch.get(b.id) ?? new Map()
                                  const place = relieverPlace(b.id, branchList, bSlots.get(5))
                                  const renderSlot = (n: number) => {
                                    const s = bSlots.get(n)
                                    return (
                                      <GuardSlotCell
                                        detachmentId={b.id} slotNumber={n}
                                        canEdit={canEditMasterLists} canMoveToReliever={place.canMoveToReliever}
                                        guardName={s?.guard_name ?? null} guardPhone={s?.guard_phone ?? null} slotExists={!!s}
                                        employeeId={s?.employee_id ?? null} isReliever={false} guardOptions={guardOptions} phonesFailed={phonesFailed}
                                      />
                                    )
                                  }
                                  const required = requiredByBranch.get(b.id) ?? 0
                                  const filled = [1, 2, 3, 4].filter((n) => { const s = bSlots.get(n); return isOccupied(s) }).length
                                  const vacant = required - filled
                                  return (
                                    <tr key={b.id} id={`store-${b.id}`} className="scroll-mt-24 hover:bg-slate-50">
                                      <td className="px-3 py-2 border border-gray-200">
                                        <div className="flex items-center gap-1.5 mb-1">
                                          {/* `TAP_MD` is INERT: this is the `hidden md:block` desktop
                                          table and the `md:hidden` card above carries the phone's
                                          own sized Link, so below `md` there is nothing to size and
                                          from `md` up it reverts. `block` is a no-op too — the Link
                                          is an in-flow child of the `flex` row above, which already
                                          blockifies it — and it states the box on the element
                                          ITSELF, so the min-height still binds if this Link is ever
                                          moved out of that flex row — and it is the only form lint:tap
                                          can see (the guard reads an element's own class string). Constant rather than
                                          a desktop-only opt-out marker: that claim has shipped FALSE twice
                                          (#1004, #1009); see RankedSection.tsx's SortHeader. */}
                                          <Link href={`/dashboard/admin/clients/detachments/${b.id}`}
                                            className={`block font-semibold text-blue-700 hover:text-blue-900 hover:underline text-sm ${TAP_MD}`}>
                                            {b.name}
                                          </Link>
                                          {canViewHistory && <HistoryButton detachmentId={b.id} branchName={b.name} />}
                                          {b.drift_reconciled_at
                                            ? <ReconciledChip at={b.drift_reconciled_at} by={reconciledByName.get(b.drift_reconciled_by ?? '') ?? null} />
                                            : driftSummary(b, bIdofs, { date: today }).inSync ? <InSyncChip /> : null}
                                          {b.status === 'single_post' && (
                                            <SinglePostBadge shift={dsHasPost ? 'DS' : 'NS'} />
                                          )}
                                          {required > 0 && (
                                            <span className={`ml-auto text-xs font-bold px-1.5 py-0.5 rounded-full ${vacant > 0 ? 'bg-red-100 text-red-700' : 'bg-green-100 text-green-700'}`}>
                                              {filled}/{required}
                                            </span>
                                          )}
                                        </div>
                                        {place.savedHere && (
                                          <div className="mt-1">
                                            <GuardSlotCell mark detachmentId={b.id} slotNumber={5} isReliever={false}
                                              guardName={place.savedHere.guard_name} guardPhone={place.savedHere.guard_phone} slotExists
                                              employeeId={place.savedHere.employee_id} guardOptions={guardOptions} phonesFailed={phonesFailed}
                                              canEdit={canEditMasterLists} canMoveToReliever={false}
                                            />
                                          </div>
                                        )}
                                        {canEditGroups && (
                                          <MoveToGroupButton detachmentId={b.id} currentGroup={currentGroup} targets={sa.targets} triggerLabel="Assign" title="Assign group" />
                                        )}
                                      </td>
                                      {dsHasPost ? (
                                        <>
                                          <DutyDsCell detachmentId={b.id} shift="ds" start={b.duty_ds_start} end={b.duty_ds_end} derivedLabel={win.ds.rangeLabel} canEdit={canEditMasterLists} />
                                          <DutyHoursDisplay hours={win.ds.hours} idofRates={win.ds.idofRates} source={win.ds.source}
                                            canMatchIdof={canMatchIdof} canEditWindow={canEditWin} canEditMasterLists={canEditMasterLists}
                                            resolve={{ detachmentId: b.id, detachmentName: b.name, shift: 'ds', windowStart: b.duty_ds_start, windowHours: win.ds.hours, idofHours: win.ds.idofHours ?? 0, idofRates: win.ds.idofRates, idofRows: dsRows }} />
                                        </>
                                      ) : (
                                        <>
                                          <td className="px-3 py-2 border border-gray-300 text-center text-gray-400">—</td>
                                          <td className="px-3 py-2 border border-gray-300 text-center text-gray-400">—</td>
                                        </>
                                      )}
                                      {renderSlot(1)}
                                      {renderSlot(2)}
                                      {renderSlot(3)}
                                      {renderSlot(4)}
                                      {(() => {
                                        const augSlot = bSlots.get(6)
                                        return (
                                          <GuardSlotCell
                                            detachmentId={b.id} slotNumber={6}
                                            canEdit={canEditMasterLists} canMoveToReliever={place.canMoveToReliever}
                                            guardName={augSlot?.guard_name ?? null} guardPhone={augSlot?.guard_phone ?? null} slotExists={!!augSlot}
                                            employeeId={augSlot?.employee_id ?? null} isReliever={false} guardOptions={guardOptions} phonesFailed={phonesFailed}
                                          />
                                        )
                                      })()}
                                      {idx === 0 && firstBranch && (
                                        <GuardSlotCell
                                          detachmentId={firstBranch.id} slotNumber={5}
                                          canEdit={canEditMasterLists} canMoveToReliever
                                          guardName={relieverSlot?.guard_name ?? null} guardPhone={relieverSlot?.guard_phone ?? null} slotExists={!!relieverSlot}
                                          employeeId={relieverSlot?.employee_id ?? null} isReliever={true}
                                          guardOptions={guardOptions} rowSpan={branchList.length} phonesFailed={phonesFailed}
                                        />
                                      )}
                                    </tr>
                                  )
                                })}
                              </Fragment>
                            )
                          })}
                        </tbody>
                      </table>
                    </div>
                  </CollapsibleSA>
                )
              })}
            </div>

            <fieldset disabled={!canEditMasterLists} className="contents">
              <TempOutSection phonesFailed={phonesFailed} rows={tempOutRows} stores={allStoreOptions} guardOptions={guardOptions} readOnly={!access.isAdmin} />
            </fieldset>
          </ManpowerCollapseProvider>
        </UndoRedoProvider>
      </div>
    </div>
  )
}
