import Link from 'next/link'
import { Fragment } from 'react'
import { Plus } from 'lucide-react'
import { createClient } from '@/lib/supabase/server'
import { requireAdmin } from '@/lib/auth'
import { logSlug } from '@/lib/monitoring/log-slug'
import { getAdminAccess, canEditSection, canViewSection } from '@/lib/admin-rbac/access'
import ReadOnlyNotice from '@/components/master-lists/ReadOnlyNotice'
import GuardSlotCell from '../_shared/GuardSlotCell'
import { relieverPlace } from '../_shared/reliever-place'
import { UndoRedoProvider, UndoRedoToolbar } from '../_shared/UndoRedoProvider'
import { loadGuardOptions } from '../_shared/guard-options-loader'
import BranchPicker from './BranchPicker'
import { DutyDsCell, DutyNsCell, DutyHoursDisplay } from './DutyCells'
import { hoursBetween, idofRowsForShift, requiredGuardsForStore, shiftHasPostForStore } from './duty-utils'
import TempOutSection from './TempOutSection'
import UnlinkedSlotsSection from './UnlinkedSlotsSection'
import type { Detachment, IdofEntry } from '@/types/master-lists'
import { selectAllInChunks } from '@/lib/supabase/chunked-in'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { TAP_MD } from '@/lib/ui/tap-target'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'
import { loadStoreGroups, emptySnapshot } from '@/lib/store-groups/snapshot'
import { resolveCanEditGroups } from '@/lib/store-groups/server'
import { groupForManpower, summarizeGroups, groupAnchorOwners, groupAnchorId } from '@/lib/store-groups/grouping'
import { UNGROUPED_LABEL } from '@/lib/store-groups/label'
import GroupHeaderLabel from '@/components/store-groups/GroupHeaderLabel'
import GroupsStrip, { GroupsUnavailableNotice } from '@/components/store-groups/GroupsStrip'
import MoveToGroupButton from '@/components/store-groups/MoveToGroupButton'
import GroupHistoryButton from '@/components/store-groups/GroupHistoryButton'
import type { StoreGroupSnapshot } from '@/lib/store-groups/types'
import { UUID_RE } from '@/lib/uuid'
import { loadManpowerPhones, withSlotPhones, withTempOutPhones } from '@/lib/manpower/guard-phones'
import { guardNameLabel } from '@/lib/manpower/guard-name'

type Branch = Detachment & { clients: { name: string } | null }
interface Slot {
  detachment_id: string
  slot_number: number
  guard_name: string | null
  guard_phone: string | null
  employee_id: string | null
}

function dutyTimeForBranch(idofs: IdofEntry[], today: string): { ds: string; ns: string } {
  const dayIdof   = idofRowsForShift(idofs, 'ds', today)[0]
  const nightIdof = idofRowsForShift(idofs, 'ns', today)[0]
  const dsHours = dayIdof   ? Number(dayIdof.hours_per_day)   : 0
  const nsHours = nightIdof ? Number(nightIdof.hours_per_day) : 0
  const ds = dsHours === 12 ? '7AM - 7PM' : dsHours === 10 ? '8AM - 6PM' : dsHours > 0 ? `${dsHours} hrs` : '—'
  const ns = nsHours === 12 ? '7PM - 7AM' : nsHours === 10 ? '8PM - 6AM' : nsHours > 0 ? `${nsHours} hrs` : '—'
  return { ds, ns }
}

function StatCard({ label, value, color }: { label: string; value: string | number; color: string }) {
  return (
    <div className={`rounded-xl border p-4 ${color}`}>
      <p className="text-2xl font-bold">{value}</p>
      <p className="text-xs font-medium mt-0.5 opacity-80">{label}</p>
    </div>
  )
}

export default async function McDonaldsPage({ searchParams }: {
  searchParams: Promise<{ panel?: string }>
}) {
  const { panel } = await searchParams
  await requireAdmin()
  // This page is requireAdmin()-only (no supervisors/SAs land here), so the
  // bare form is correct — see the "Which form of canEdit" table in
  // docs/superpowers/specs/2026-08-24-master-lists-section-key-design.md §6.
  const access = await getAdminAccess()
  const canEdit = canEditSection(access, 'master-lists')
  const supabase = await createClient()

  // Every read below reports its `.error`. A failed fetch used to look exactly like an empty
  // list ("No McDonald's branches yet"), which is the wrong thing to tell a manager mid-outage.
  //
  // Two tiers. `loadErrors` = reads the page cannot be drawn truthfully without (the client lookup,
  // the branch list, the guard slots, the IDOF ledger): any failure replaces the page with an error panel, because a
  // partial grid reads as "no guards needed". `degraded` = reads that only feed one side section
  // (unlinked-slot counts, SA names, the temporary-out list, the guard picker's list): log, render that section empty, and say
  // so in an amber note instead of taking the whole page down.
  const loadErrors: string[] = []
  const degraded: string[] = []
  const noteError = (label: string, error: { message?: string; code?: string } | null | undefined, opts?: { degrade?: boolean }) => {
    if (!error) return
    console.error('[master-lists/stores] read failed', { label: logSlug(label), code: error.code, error })
    ;(opts?.degrade ? degraded : loadErrors).push(label)
  }

  const { data: mcdoClient, error: mcdoClientError } = await supabase
    .from('clients').select('id').eq('name', 'McDonalds').single()
  // .single() reports PGRST116 for "no such client" - that is an empty page, not a failure.
  if (mcdoClientError?.code !== 'PGRST116') noteError('McDonalds client lookup', mcdoClientError)
  const mcdoId = (mcdoClient as { id: string } | null)?.id

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const supaAny = supabase as any
  // Pages a read past PostgREST's 1,000-row cap (h18; fetchAllRows appends the unique id tiebreak, h17: branch_guard_slots is ~350 rows
  // today and grows toward ~1,100) but keeps the { data, error } shape noteError reads: a failed page is the error, never a short list.
  const readAll = async <T,>(build: () => unknown): Promise<{ data: T[] | null; error: { message?: string; code?: string } | null }> => {
    try { return { data: await fetchAllRows<T>(build), error: null } } catch (e) { return { data: null, error: e as { message?: string; code?: string } } }
  }
  const [
    { data: branchesData, error: branchesError },
    { data: allSlots, error: slotsError },
    { data: tempOutData, error: tempOutError },
    phoneLoad,
  ] = mcdoId
    ? await Promise.all([
        supabase.from('detachments').select('*, clients(name)').eq('client_id', mcdoId)
          .order('store_group', { ascending: true, nullsFirst: false }).order('name', { ascending: true }),
        // Phone columns are closed to the session client: read the names here, merge the phones from the gated RPCs below.
        readAll<Record<string, unknown>>(() => supaAny.from('branch_guard_slots').select('detachment_id, slot_number, guard_name, employee_id')),
        readAll<Record<string, unknown>>(() => supaAny.from('temp_out_guards')
          .select('id, detachment_id, guard_name, employee_id, reason, created_at, start_date, end_date, detachments(name)')
          .order('created_at', { ascending: false })),
        loadManpowerPhones(supabase),
      ])
    : [{ data: [], error: null }, { data: [], error: null }, { data: [], error: null }, null]
  noteError('branches (detachments)', branchesError)
  noteError('branch guard slots', slotsError)
  noteError('temporary-out guards', tempOutError, { degrade: true })
  // Phone numbers are a side feature of the grid: a failed read shows every phone as unavailable (and the edit
  // forms keep the stored phone) instead of hiding the page.
  const phonesFailed = phoneLoad?.failed ?? false
  if (phonesFailed) degraded.push('guard phone numbers')
  const slotPhones = phoneLoad?.slotPhones ?? new Map<string, string>()
  const tempOutPhones = phoneLoad?.tempOutPhones ?? new Map<string, string>()

  const hasText = (v: string | null) => !!v && v.trim() !== ''
  // Filled = the slot ROW exists (set_guard_slot deletes the row on clear): the rollup, GuardSlotCell and the Stores page apply the same rule.
  // Never a name-or-phone test: an SA of another client gets no phone (#2448), and that must not make a phone-only slot look vacant.
  const isOccupied = (s: Slot | null | undefined) => !!s
  const [{ data: unlinkedSlotRows, error: unlinkedSlotsError }, { data: unlinkedTempOutRows, error: unlinkedTempOutError }] = await Promise.all([
    readAll<Record<string, unknown>>(() => supaAny.from('branch_guard_slots').select('detachment_id, slot_number, guard_name')
      .is('employee_id', null)),
    readAll<Record<string, unknown>>(() => supaAny.from('temp_out_guards').select('id, guard_name')
      .is('employee_id', null)),
  ])
  noteError('unlinked guard slots', unlinkedSlotsError, { degrade: true })
  noteError('unlinked temporary-out guards', unlinkedTempOutError, { degrade: true })
  const countUnlinked = (rows: { guard_name: string | null; guard_phone: string | null }[] | null) =>
    (rows ?? []).filter((r) => hasText(r.guard_name) || hasText(r.guard_phone)).length
  const unlinkedSlots = countUnlinked(withSlotPhones((unlinkedSlotRows ?? []) as { detachment_id: string; slot_number: number; guard_name: string | null }[], slotPhones))
  const unlinkedTempOuts = countUnlinked(withTempOutPhones((unlinkedTempOutRows ?? []) as { id: string; guard_name: string | null }[], tempOutPhones))
  const unlinkedCount = unlinkedSlots + unlinkedTempOuts

  const branches = (branchesData ?? []) as unknown as Branch[]
  // 223 McDonald's detachments — chunk the `.in()` filter so the query string
  // stays inside what Vercel will forward intact. A truncated URL here returns
  // a partial IDOF ledger with no error, under-reporting authorized headcount
  // across the whole masterlist. It throws rather than returning a short list, and it is a critical read:
  // without it the required counts are wrong. No branches (not loaded, or none) = no read.
  let idofs: IdofEntry[] = []
  try {
    idofs = await selectAllInChunks<IdofEntry>(branches.map((b) => b.id), (chunk) =>
      supabase.from('idof_entries').select('*').in('detachment_id', chunk))
  } catch (e) {
    noteError('authorized headcount (IDOF)', e as { message?: string; code?: string })
  }

  // A partial page is worse than none (missing branches read as "no guards needed", a missing slot
  // list reads as vacancies), so a failed critical read replaces the page body with an error panel.
  if (loadErrors.length > 0) {
    return (
      <div className="max-w-full">
        <div className="px-4 py-4 md:px-6 md:py-6 space-y-5">
          <div>
            <h1 className="text-xl font-bold text-gray-900">Manpower</h1>
            <p className="text-sm text-gray-500 mt-0.5">Branch manpower and deployment monitoring.</p>
          </div>
          <div role="alert" className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-900">
            Could not load Manpower data right now (failed: {loadErrors.join(', ')}). Reload the page; if it keeps failing, tell an administrator.
          </div>
        </div>
      </div>
    )
  }

  const slots = withSlotPhones((allSlots ?? []) as unknown as Omit<Slot, 'guard_phone'>[], slotPhones) as Slot[]

  const slotsByBranch = new Map<string, Map<number, Slot>>()
  for (const s of slots) {
    if (!slotsByBranch.has(s.detachment_id)) slotsByBranch.set(s.detachment_id, new Map())
    slotsByBranch.get(s.detachment_id)!.set(s.slot_number, s)
  }
  const idofsByBranch = new Map<string, IdofEntry[]>()
  for (const e of idofs) {
    if (!idofsByBranch.has(e.detachment_id)) idofsByBranch.set(e.detachment_id, [])
    idofsByBranch.get(e.detachment_id)!.push(e)
  }

  const tempOutRows = withTempOutPhones((tempOutData ?? []) as unknown as {
    id: string; detachment_id: string | null; guard_name: string | null
    employee_id: string | null
    reason: string | null; start_date: string | null; end_date: string | null; detachments: { name: string } | null
  }[], tempOutPhones).map((r) => ({ ...r, branch_name: r.detachments?.name ?? null }))

  const allStoreOptions = branches.map((b) => ({
    id: b.id, name: b.name, sa_name_raw: b.sa_name_raw, status: b.status,
  }))

  // Stored numbers are gapless and identical on every surface (spec §3), so the page shows
  // them as-is: no on-screen renumbering. Group, status and SA key all come from ONE snapshot
  // (load_store_groups). This page never hides branches, so a slim hidden row only appears for a
  // group whose members all sit outside this list; the default includeHidden keeps the sequence continuous.
  // A loader failure must not take the page down: log it and fall back to an empty snapshot with the
  // edit controls hidden (the numbers would be unreliable to edit against). mcdoId is undefined when
  // the client row is missing; there is nothing to load then.
  const [loadedSnapshot, canEditResolved] = await Promise.all([
    mcdoId
      ? loadStoreGroups(supabase, mcdoId).catch((e: unknown): StoreGroupSnapshot | null => {
          console.error('[master-lists/stores] load_store_groups failed; showing ungrouped, read-only', e)
          return null
        })
      : Promise.resolve(emptySnapshot()),
    resolveCanEditGroups(supabase, { isAdmin: true, isSa: false, adminAccess: access, clientId: mcdoId ?? null }),
  ])
  const groupSnapshot = loadedSnapshot ?? emptySnapshot()
  const canEditGroups = loadedSnapshot !== null && canEditResolved

  // SA names for every uuid sa_key the snapshot carries - the same set of SAs the grid groups by - the way
  // the Manpower pages do (employees by id), NOT only on-duty SAs: an off-duty SA who holds a key must be
  // named, not "Unknown SA". Raw / unassigned keys carry their own label and need no lookup. Non-critical:
  // a failure leaves those SAs as "Unknown SA" and says so, it does not take the page down.
  const saKeyIds = [...new Set(groupSnapshot.branches.map((b) => b.saKey).filter((k) => UUID_RE.test(k)))]
  const saNameById = new Map<string, string>()
  if (saKeyIds.length > 0) {
    try {
      const saRows = await selectAllInChunks<{ id: string; full_name: string | null }>(saKeyIds, (chunk) =>
        supabase.from('employees').select('id, full_name').in('id', chunk))
      for (const e of saRows) saNameById.set(e.id, e.full_name ?? 'Unknown SA')
    } catch (e) {
      noteError('SA names', e as { message?: string; code?: string }, { degrade: true })
    }
  }
  const saList = groupForManpower(branches, groupSnapshot, saNameById, 'Unassigned')

  // Load guard options for dropdown
  const { options: guardOptions, pickerPhonesFailed, rosterFailed } = await loadGuardOptions(supabase)
  if (rosterFailed) degraded.push('guard list (the guard search may miss people)')
  // Notice only: picks stay correct (the server resolves the typed number), so this does not feed `phonesFailed`, which locks editing.
  if (pickerPhonesFailed) degraded.push('guard phone matching (pick guards by name)')

  // Stat computations — "required" for today follows the per-store source rule (CLAUDE.md invariant #3): the IDOF ledger
  // (permanent + temporary) for a store with a permanent IDOF; otherwise the saved ds_count/ns_count plus the live temporary delta
  const today = getRequestTodayPHT()
  const totalBranches = branches.length
  const mcdoBranchIds = new Set(branches.map((b) => b.id))
  const requiredByBranch = new Map<string, number>()
  for (const b of branches) {
    const bIdofs = idofsByBranch.get(b.id) ?? []
    requiredByBranch.set(b.id, requiredGuardsForStore(bIdofs, today, b))
  }
  const totalRequired = branches.reduce((sum, b) => sum + (requiredByBranch.get(b.id) ?? 0), 0)
  // Compute lacking per-branch so overfilled or zero-required branches don't skew the total
  let vacantLineGuards = 0
  for (const b of branches) {
    const required = requiredByBranch.get(b.id) ?? 0
    const bSlots = slotsByBranch.get(b.id) ?? new Map()
    const filled = [1, 2, 3, 4].filter((n) => { const s = bSlots.get(n); return isOccupied(s) }).length
    vacantLineGuards += Math.max(0, required - filled)
  }
  // One reliever per displayed group AND per SA's Ungrouped bucket (D1); slim hidden-group rows
  // carry none and are not counted. Same summary the Manpower pages use for "Total Lacking".
  const isVacantReliever = (first: { id: string }) => {
    const s = slotsByBranch.get(first.id)?.get(5)
    return !isOccupied(s)
  }
  const groupsSummary = summarizeGroups(saList, isVacantReliever)
  const vacantRelievers = groupsSummary.vacantRelievers
  // One DOM id per group number, on the header of the SA the strip chip links to (in the deploy window one
  // number can render under two SAs; ids must stay unique) - see groupAnchorOwners.
  const anchorOwners = groupAnchorOwners(saList)
  const vacancies = vacantLineGuards + vacantRelievers
  const tempOutCount = tempOutRows.length

  return (
    <div className="max-w-full">
      <div className="px-4 py-4 md:px-6 md:py-6 space-y-5">
      {/* Header */}
      <div className="flex items-start justify-between">
        <div>
          <h1 className="text-xl font-bold text-gray-900">Manpower</h1>
          <p className="text-sm text-gray-500 mt-0.5">Branch manpower and deployment monitoring.</p>
        </div>
        <div className="flex flex-wrap items-center justify-end gap-2">
          {/* Group change history (admins with master-lists view only; a Sheet, so the read-only fieldset never reaches it). */}
          {mcdoId && canViewSection(access, 'master-lists') ? <GroupHistoryButton clientId={mcdoId} /> : null}
          {/* A branch is a detachment, so this opens Add Detachment with McDonald's preselected. That page is guarded by the
              CLIENTS section, not master-lists: offer the button only to someone it will let in. */}
          {canEditSection(access, 'clients') && mcdoId ? (
            <Button asChild className={TAP_MD}>
              <Link href={`/dashboard/admin/clients/detachments/new?client_id=${mcdoId}`}>
                <Plus aria-hidden="true" />
                Add branch
              </Link>
            </Button>
          ) : null}
        </div>
      </div>

      {!canEdit && (
        <ReadOnlyNotice>
          Read-only — your classification can view Manpower but not change it.
        </ReadOnlyNotice>
      )}

      {loadedSnapshot === null && <GroupsUnavailableNotice />}
      {degraded.length > 0 && (
        <p role="status" className="rounded-xl border border-amber-300 bg-amber-50 px-4 py-3 text-sm font-semibold text-amber-900">
          Some data could not be loaded right now and is shown empty or incomplete: {degraded.join(', ')}. Reload the page to retry.
        </p>
      )}

      {/* Stat Cards */}
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
        <StatCard label="Total Branches" value={totalBranches} color="bg-blue-50 border-blue-200 text-blue-900" />
        <StatCard label="Total Required Guards" value={totalRequired} color="bg-green-50 border-green-200 text-green-900" />
        <StatCard label="Total Lacking" value={vacancies} color={vacancies > 0 ? 'bg-red-50 border-red-200 text-red-900' : 'bg-gray-50 border-gray-200 text-gray-800'} />
        <StatCard label="Temporary Out" value={tempOutCount} color={tempOutCount > 0 ? 'bg-amber-50 border-amber-200 text-amber-900' : 'bg-gray-50 border-gray-200 text-gray-800'} />
      </div>

      {/* Same read-only convention as the grid below, applied INSIDE the
          panel: its Link/Clear buttons are native controls the `readOnly`
          fieldset reaches, while the Review/Hide toggle stays live — a
          fieldset around the whole panel would disable the toggle too. Its
          write actions are also classification-gated server-side. */}
      <UnlinkedSlotsSection
        initialCount={unlinkedCount}
        autoExpand={panel === 'unlinked'}
        guardOptions={guardOptions}
        readOnly={!canEdit}
      />

      <UndoRedoProvider>
        {/* BranchPicker, DutyDsCell/DutyNsCell and TempOutSection are native input/button
            controls the disabled fieldset reaches (DutyCells' portal-based
            ResolveDriftPopover is dormant here — this page never passes `resolve`);
            `contents` keeps the layout untouched. GuardSlotCell's editor is a portal,
            gated by its canEdit prop. The store-group editors are different:
            the mobile GroupHeaderLabel editor is a portalled Sheet and the MoveToGroupButton
            popover is portalled to <body>, and portalled UI escapes a disabled fieldset. So
            they are not gated by the fieldset but by canEditGroups (admin branch =
            canEditSection(access, 'master-lists') = canEdit, so canEditGroups ⊆ canEdit): the
            triggers are not rendered at all unless canEditGroups, hence nothing portalled can
            open for a read-only admin. */}
        <fieldset disabled={!canEdit} className="contents">
        {/* Toolbar */}
        <div className="flex items-center gap-2">
          <UndoRedoToolbar />
        </div>

        {branches.length === 0 && (
          <p className="text-center text-gray-400 py-10">No McDonald&apos;s branches yet.</p>
        )}

        {/* ── MOBILE CARD VIEW (hidden on md+) ── */}
        <div className="md:hidden space-y-4">
          {loadedSnapshot !== null && <GroupsStrip summary={groupsSummary} anchorSuffix="-m" />}
          {saList.map((sa) => (
            <div key={sa.saKey} className="space-y-3">
              {/* SA header */}
              <div className="flex items-center gap-2">
                <div className="w-1 h-5 rounded-full bg-blue-600" />
                <span className="text-sm font-bold text-gray-800">{sa.saLabel}</span>
                <span className="text-xs text-gray-400">
                  {sa.buckets.reduce((n, bk) => n + (bk.kind === 'hidden' ? 0 : bk.branches.length), 0)} branches
                </span>
              </div>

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
                    {/* Group header card */}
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

                    {/* Group Reliever tile */}
                    {firstBranch && (
                      <div className="rounded-lg border border-cyan-200 bg-cyan-50 overflow-hidden">
                        <div className="px-3 py-1.5 text-xs font-semibold text-cyan-800 uppercase tracking-wider" style={{ backgroundColor: '#0E4F6B', color: 'white' }}>
                          Group Reliever
                        </div>
                        <div className="p-2">
                          <GuardSlotCell
                            detachmentId={firstBranch.id} slotNumber={5}
                            canEdit={canEdit} canMoveToReliever
                            guardName={relieverSlot?.guard_name ?? null} guardPhone={relieverSlot?.guard_phone ?? null} slotExists={!!relieverSlot}
                            employeeId={relieverSlot?.employee_id ?? null} isReliever={true}
                            guardOptions={guardOptions} phonesFailed={phonesFailed} mode="tile"
                          />
                        </div>
                      </div>
                    )}

                    {/* Branch cards */}
                    {branchList.map((b) => {
                      const bIdofs = idofsByBranch.get(b.id) ?? []
                      const derived = dutyTimeForBranch(bIdofs, today)
                      const dsHasPost = shiftHasPostForStore(bIdofs, 'ds', today, b)
                      const nsHasPost = shiftHasPostForStore(bIdofs, 'ns', today, b)
                      const dsHrs = hoursBetween(b.duty_ds_start, b.duty_ds_end)
                      const nsHrs = hoursBetween(b.duty_ns_start, b.duty_ns_end)
                      const bSlots = slotsByBranch.get(b.id) ?? new Map()
                      const place = relieverPlace(b.id, branchList, bSlots.get(5))
                      const required = requiredByBranch.get(b.id) ?? 0
                      const filled = [1, 2, 3, 4].filter((n) => { const s = bSlots.get(n); return isOccupied(s) }).length
                      const vacant = required - filled
                      return (
                        <div key={b.id} className="bg-white rounded-xl border border-gray-200 shadow-sm overflow-hidden">
                          {/* Branch name bar */}
                          <div className="px-3 py-2.5 border-b border-gray-100 flex items-center justify-between gap-2">
                            <div className="min-w-0">
                              <Link href={`/dashboard/admin/clients/detachments/${b.id}`}
                                className={cn(TAP_MD, 'font-semibold text-blue-700 hover:underline text-sm truncate block')}>
                                {b.name}
                              </Link>
                              {place.savedHere && (
                                <div className="mt-1">
                                  <GuardSlotCell mark mode="tile" detachmentId={b.id} slotNumber={5} isReliever={false}
                                    guardName={place.savedHere.guard_name} guardPhone={place.savedHere.guard_phone} slotExists
                                    employeeId={place.savedHere.employee_id} guardOptions={guardOptions} phonesFailed={phonesFailed}
                                    canEdit={canEdit} canMoveToReliever={false}
                                  />
                                </div>
                              )}
                              {canEditGroups && (
                                <div className="mt-1 flex gap-1">
                                  <MoveToGroupButton detachmentId={b.id} currentGroup={currentGroup} targets={sa.targets} triggerLabel="Move" title="Move to another group" />
                                </div>
                              )}
                            </div>
                            <div className="flex items-center gap-1.5 shrink-0">
                              <HistoryButton detachmentId={b.id} branchName={b.name} />
                              {required > 0 && (
                                <span className={`text-xs font-bold px-1.5 py-0.5 rounded-full ${vacant > 0 ? 'bg-red-100 text-red-700' : 'bg-green-100 text-green-700'}`}>
                                  {filled}/{required}
                                </span>
                              )}
                            </div>
                          </div>

                          {/* Duty times */}
                          <div className="px-3 py-2 grid grid-cols-2 gap-x-4 gap-y-1 text-xs border-b border-gray-100">
                            <div className="flex items-center gap-1.5">
                              <span className="font-medium text-gray-500 w-7">DS</span>
                              <span className={`font-mono ${dsHasPost ? 'text-gray-800' : 'text-gray-400'}`}>
                                {dsHasPost ? (b.duty_ds_start && b.duty_ds_end ? `${b.duty_ds_start}–${b.duty_ds_end}` : derived.ds) : '—'}
                              </span>
                              {dsHasPost && dsHrs > 0 && <span className="text-gray-400 ml-auto">{dsHrs}h</span>}
                            </div>
                            <div className="flex items-center gap-1.5">
                              <span className="font-medium text-gray-500 w-7">NS</span>
                              <span className={`font-mono ${nsHasPost ? 'text-gray-800' : 'text-gray-400'}`}>
                                {nsHasPost ? (b.duty_ns_start && b.duty_ns_end ? `${b.duty_ns_start}–${b.duty_ns_end}` : derived.ns) : '—'}
                              </span>
                              {nsHasPost && nsHrs > 0 && <span className="text-gray-400 ml-auto">{nsHrs}h</span>}
                            </div>
                          </div>

                          {/* Guard slots 2×2 grid */}
                          <div className="p-2 grid grid-cols-2 gap-1.5">
                            {[1, 2, 3, 4].map((n) => {
                              const s = bSlots.get(n)
                              return (
                                <div key={n} className="space-y-0.5">
                                  <p className="text-xs text-gray-400 font-medium text-center">Slot {n}</p>
                                  <GuardSlotCell
                                    detachmentId={b.id} slotNumber={n}
                                    canEdit={canEdit} canMoveToReliever={place.canMoveToReliever}
                                    guardName={s?.guard_name ?? null} guardPhone={s?.guard_phone ?? null} slotExists={!!s}
                                    employeeId={s?.employee_id ?? null} isReliever={false}
                                    guardOptions={guardOptions} phonesFailed={phonesFailed} mode="tile"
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
          ))}
        </div>

        {/* ── DESKTOP TABLE VIEW (hidden on mobile) ── */}
        <div className="hidden md:block space-y-4">
          {loadedSnapshot !== null && <GroupsStrip summary={groupsSummary} anchorSuffix="" />}
          {saList.map((sa) => (
            <div key={sa.saKey} className="space-y-1">
              {/* SA section label */}
              <div className="flex items-center gap-2 px-1">
                <div className="w-1 h-5 rounded-full bg-blue-600" />
                <span className="text-sm font-bold text-gray-800">{sa.saLabel}</span>
                <span className="text-xs text-gray-400">
                  {sa.buckets.reduce((n, bk) => n + (bk.kind === 'hidden' ? 0 : bk.branches.length), 0)} branches
                </span>
              </div>

              <div className="bg-white rounded-xl border border-gray-200 overflow-x-auto shadow-sm">
                <table className="w-full text-sm text-gray-900 border-collapse">
                  <thead>
                    <tr style={{ backgroundColor: '#0F172A' }} className="text-white">
                      <th className="px-3 py-3 text-left text-xs font-bold uppercase tracking-widest border border-white/10 min-w-[160px]">Branch</th>
                      <th className="px-3 py-3 text-center text-xs font-bold uppercase tracking-widest border border-white/10 min-w-[140px]">DS (Day Shift)</th>
                      <th className="px-3 py-3 text-center text-xs font-bold uppercase tracking-widest border border-white/10 w-20">DS Hrs</th>
                      <th className="px-3 py-3 text-center text-xs font-bold uppercase tracking-widest border border-white/10 min-w-[140px]">NS (Night Shift)</th>
                      <th className="px-3 py-3 text-center text-xs font-bold uppercase tracking-widest border border-white/10 w-20">NS Hrs</th>
                      <th className="px-3 py-3 text-center text-xs font-bold uppercase tracking-widest border border-white/10 min-w-[140px]">1</th>
                      <th className="px-3 py-3 text-center text-xs font-bold uppercase tracking-widest border border-white/10 min-w-[140px]">2</th>
                      <th className="px-3 py-3 text-center text-xs font-bold uppercase tracking-widest border border-white/10 min-w-[140px]">3</th>
                      <th className="px-3 py-3 text-center text-xs font-bold uppercase tracking-widest border border-white/10 min-w-[140px]">4</th>
                      <th className="px-3 py-3 text-center text-xs font-bold uppercase tracking-widest border border-white/10 min-w-[160px]" style={{ backgroundColor: '#0E4F6B' }}>
                        Group Reliever
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {sa.buckets.map((bucket) => {
                      if (bucket.kind === 'hidden') {
                        return (
                          <tr key={`hidden-${bucket.ref.storeGroup}`} id={groupAnchorId(anchorOwners, sa.saKey, bucket.ref.storeGroup, '')} className="scroll-mt-24 bg-blue-50">
                            <td colSpan={10} className="px-4 py-1.5">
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
                            <td colSpan={10} className="px-4 py-2">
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
                            const derived = dutyTimeForBranch(bIdofs, today)
                            const dsHasPost = shiftHasPostForStore(bIdofs, 'ds', today, b)
                            const nsHasPost = shiftHasPostForStore(bIdofs, 'ns', today, b)
                            const dsHrs = hoursBetween(b.duty_ds_start, b.duty_ds_end)
                            const nsHrs = hoursBetween(b.duty_ns_start, b.duty_ns_end)
                            const bSlots = slotsByBranch.get(b.id) ?? new Map()
                            const place = relieverPlace(b.id, branchList, bSlots.get(5))
                            const renderSlot = (n: number) => {
                              const s = bSlots.get(n)
                              return (
                                <GuardSlotCell
                                  detachmentId={b.id} slotNumber={n}
                                  canEdit={canEdit} canMoveToReliever={place.canMoveToReliever}
                                  guardName={s?.guard_name ?? null} guardPhone={s?.guard_phone ?? null} slotExists={!!s}
                                  employeeId={s?.employee_id ?? null} isReliever={false} guardOptions={guardOptions} phonesFailed={phonesFailed}
                                />
                              )
                            }
                            const required = requiredByBranch.get(b.id) ?? 0
                            const filled = [1, 2, 3, 4].filter((n) => { const s = bSlots.get(n); return isOccupied(s) }).length
                            const vacant = required - filled
                            return (
                              <tr key={b.id} className="hover:bg-slate-50">
                                <td className="px-3 py-2 border border-gray-200">
                                  <div className="flex items-center gap-1.5 mb-1">
                                    {/* `TAP_MD` is INERT here: this is the `hidden md:block` desktop
                                        table (the `md:hidden` card above carries the phone's own
                                        sized Link), so below `md` there is nothing to size and from
                                        `md` up it reverts. `block` is likewise a no-op — the Link is
                                        an in-flow child of the `flex` row above, which already
                                        blockifies it — and it states the box on the element
                                        ITSELF, so the min-height still binds if this Link is ever
                                        moved out of that flex row — and it is the only form lint:tap
                                        can see, since the guard reads an element's own class string,
                                        never its parent's. Constant, not a desktop-only opt-out marker: that claim
                                        has shipped false twice (#1004, #1009). */}
                                    <Link href={`/dashboard/admin/clients/detachments/${b.id}`}
                                      className={cn(TAP_MD, 'block font-semibold text-blue-700 hover:text-blue-900 hover:underline text-sm')}>
                                      {b.name}
                                    </Link>
                                    <HistoryButton detachmentId={b.id} branchName={b.name} />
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
                                        canEdit={canEdit} canMoveToReliever={false}
                                      />
                                    </div>
                                  )}
                                  {canEditGroups && (
                                    <div className="flex gap-1">
                                      <MoveToGroupButton detachmentId={b.id} currentGroup={currentGroup} targets={sa.targets} triggerLabel="Move" title="Move to another group" />
                                      {bucket.kind === 'group' && (
                                        <BranchPicker detachmentId={b.id} branchName={b.name} allStores={allStoreOptions} />
                                      )}
                                    </div>
                                  )}
                                </td>
                                {dsHasPost ? (
                                  <>
                                    <DutyDsCell detachmentId={b.id} shift="ds" start={b.duty_ds_start} end={b.duty_ds_end} derivedLabel={derived.ds} />
                                    <DutyHoursDisplay hours={dsHrs} />
                                  </>
                                ) : (
                                  <>
                                    <td className="px-3 py-2 border border-gray-300 text-center text-gray-400">—</td>
                                    <td className="px-3 py-2 border border-gray-300 text-center text-gray-400">—</td>
                                  </>
                                )}
                                {nsHasPost ? (
                                  <>
                                    <DutyNsCell detachmentId={b.id} shift="ns" start={b.duty_ns_start} end={b.duty_ns_end} derivedLabel={derived.ns} />
                                    <DutyHoursDisplay hours={nsHrs} />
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
                                {idx === 0 && firstBranch && (
                                  <GuardSlotCell
                                    detachmentId={firstBranch.id} slotNumber={5}
                                    canEdit={canEdit} canMoveToReliever
                                    guardName={relieverSlot?.guard_name ?? null} guardPhone={relieverSlot?.guard_phone ?? null} slotExists={!!relieverSlot}
                                    employeeId={relieverSlot?.employee_id ?? null} isReliever={true}
                                    guardOptions={guardOptions} phonesFailed={phonesFailed} rowSpan={branchList.length}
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
            </div>
          ))}
        </div>

        <TempOutSection phonesFailed={phonesFailed} rows={tempOutRows} stores={allStoreOptions} guardOptions={guardOptions} />
        </fieldset>
      </UndoRedoProvider>
      </div>
    </div>
  )
}

// Client component for the history icon button + modal
import HistoryButtonClient from './_HistoryButton'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'

export const metadata = { title: 'Stores' }

function HistoryButton({ detachmentId, branchName }: { detachmentId: string; branchName: string }) {
  return <HistoryButtonClient detachmentId={detachmentId} branchName={branchName} />
}
