// lib/guard-manpower/load.ts
//
// Read-only Manpower for a GUARD: the whole area of the Security Assistant (SA) the guard belongs to, names only (a temp-out guard's admin-entered reason is not read: free text, R1-F3).
//
// "Belongs to" = every detachment where the guard holds a branch_guard_slots row; that detachment's SA is the
// store-group SA key (load_store_groups -> snapshot.saKeyById, the one definition every grouping surface uses).
// The area is every store under that key, across all groups. A store with no SA ('unassigned') has no area, so only
// the guard's own store(s) show for it. A guard slotted under several SAs, or in both clients, sees each.
//
// Runs on the caller's SESSION client (load_store_groups is SECURITY INVOKER), with one exception: temp_out_guards is
// read with the service role (the read rules of that table name the admin tier), limited to the store ids worked out
// from the subject guard's own slots and to TEMP_OUT_COLS; the page's own scope is the only gate on that read. It never
// selects a phone column: guard_phone is not in any column list below, and the view model carries names and counts only,
// so a number cannot reach the page or the client payload.
// `today` is a parameter (CLAUDE.md invariant #5: no clock read in a shared loader).
import { DETACHMENT_ACTIVE_STATUSES } from '@/lib/detachment-statuses'
import { selectAllInChunks } from '@/lib/supabase/chunked-in'
import { createAdminClient } from '@/lib/supabase/admin'
import { loadStoreGroups, emptySnapshot } from '@/lib/store-groups/snapshot'
import { groupForManpower } from '@/lib/store-groups/grouping'
import { UNGROUPED_LABEL, formatGroupLabel } from '@/lib/store-groups/label'
import {
  requiredGuardsForDate, hasLiveRequirement, expectedShiftWindows, shiftHasPost, fmtHrs, countLedgerForStore, idofCoversStore,
} from '@/app/dashboard/admin/master-lists/stores/duty-utils'
import type { IdofEntry } from '@/types/master-lists'
import type { StoreGroupSnapshot } from '@/lib/store-groups/types'

/** The clients that have a Manpower page today, with what each one's page shows. */
const CLIENTS = [
  { client: 'McDonalds', label: "McDonald's", showNs: true, augmentSlot: false },
  { client: 'Planet Sports', label: 'Planet Sports', showNs: false, augmentSlot: true },
] as const
export type GuardManpowerClientName = (typeof CLIENTS)[number]['client']

export interface GuardManpowerSlot { slot: number; name: string | null; filled: boolean; isMe: boolean }
export interface GuardManpowerShift { label: string; hours: string }
export interface GuardManpowerBranch {
  id: string
  name: string
  singlePost: boolean
  /** The guard has a slot at this store. */
  isOwnStore: boolean
  ds: GuardManpowerShift | null
  /** null when the client has no night shift column (Planet Sports) or the store has no night post. */
  ns: GuardManpowerShift | null
  required: number
  filled: number
  /** Slots 1-4. */
  slots: GuardManpowerSlot[]
  /** Planet Sports "Augment" slot (6); null for clients without one. */
  augment: GuardManpowerSlot | null
}
export interface GuardManpowerBucket {
  key: string
  label: string
  reliever: GuardManpowerSlot
  branches: GuardManpowerBranch[]
}
export interface GuardManpowerSa { saKey: string; saLabel: string; buckets: GuardManpowerBucket[] }
export interface GuardManpowerTempOut {
  id: string
  /** Nullable: a name-less (phone-only) temp-out line. Render through guardNameLabel. */
  guardName: string | null
  branchName: string | null
  startDate: string | null
  endDate: string | null
}
export interface GuardManpowerClient {
  client: GuardManpowerClientName
  label: string
  stats: { totalBranches: number; totalRequired: number; vacancies: number; tempOut: number }
  sas: GuardManpowerSa[]
  tempOuts: GuardManpowerTempOut[]
}
export interface GuardManpowerData {
  /** The guard holds at least one slot somewhere. False -> "not assigned to a store yet". */
  hasAssignment: boolean
  /** load_store_groups failed for some client: that client shows only the guard's own store(s), ungrouped. */
  groupsUnavailable: boolean
  clients: GuardManpowerClient[]
}

interface DetRow {
  id: string; name: string; status: string
  ds_count: number | null; ns_count: number | null; start_date: string | null
  duty_ds_start: string | null; duty_ds_end: string | null
  duty_ns_start: string | null; duty_ns_end: string | null
  shift_cutoff_time: string | null
}
interface SlotRow { detachment_id: string; slot_number: number; guard_name: string | null; employee_id: string | null }
interface TempOutRow {
  id: string; detachment_id: string | null; guard_name: string | null
  start_date: string | null; end_date: string | null
}

// Column lists are explicit on purpose (no `*`, no phone column): see the header.
const DET_COLS = 'id, name, status, ds_count, ns_count, start_date, duty_ds_start, duty_ds_end, duty_ns_start, duty_ns_end, shift_cutoff_time'
const IDOF_COLS = 'id, detachment_id, request_type, post_type, shift, start_date, end_date, hours_per_day, idof_number, '
  + ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'].flatMap((d) => [`${d}_ds_count`, `${d}_ns_count`]).join(', ')
const SLOT_COLS = 'detachment_id, slot_number, guard_name, employee_id'
const TEMP_OUT_COLS = 'id, detachment_id, guard_name, start_date, end_date'

const ACTIVE = new Set<string>(DETACHMENT_ACTIVE_STATUSES)
const UNASSIGNED_LABEL = 'Your store'

export async function loadGuardManpower(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  supabase: any,
  opts: { employeeId: string; today: string },
): Promise<GuardManpowerData> {
  const { employeeId, today } = opts

  const { data: ownSlotRows, error: ownErr } = await supabase
    .from('branch_guard_slots').select('detachment_id').eq('employee_id', employeeId)
  if (ownErr) throw new Error('Could not read the guard\'s slots')
  const ownIds = Array.from(new Set(((ownSlotRows ?? []) as { detachment_id: string }[]).map((r) => r.detachment_id)))
  if (ownIds.length === 0) return { hasAssignment: false, groupsUnavailable: false, clients: [] }

  const ownDets = await selectAllInChunks<{ id: string; client_id: string | null; clients: { name: string } | null }>(
    ownIds, (chunk) => supabase.from('detachments').select('id, client_id, clients(name)').in('id', chunk))

  const perClient = await Promise.all(CLIENTS.map(async (cfg) => {
    const mine = ownDets.filter((d) => d.clients?.name === cfg.client && d.client_id)
    if (mine.length === 0) return null
    return loadClient(supabase, cfg, mine[0].client_id as string, new Set(mine.map((d) => d.id)), employeeId, today)
  }))

  const loaded = perClient.filter((c): c is NonNullable<typeof c> => c !== null)
  return {
    hasAssignment: true,
    groupsUnavailable: loaded.some((c) => c.groupsUnavailable),
    clients: loaded.map((c) => c.client),
  }
}

async function loadClient(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  supabase: any,
  cfg: (typeof CLIENTS)[number],
  clientId: string,
  ownIds: Set<string>,
  employeeId: string,
  today: string,
): Promise<{ client: GuardManpowerClient; groupsUnavailable: boolean }> {
  // A loader failure must not take the page down: log, then fall back to the guard's own stores, ungrouped.
  let loaded: StoreGroupSnapshot | null = null
  try {
    loaded = await loadStoreGroups(supabase, clientId)
  } catch (e) {
    console.error('[guard-manpower] load_store_groups failed; showing own stores only', e)
  }
  const snapshot = loaded ?? emptySnapshot()

  // The guard's SA key(s); 'unassigned' (no SA) has no area, only the guard's own store.
  const saKeys = new Set<string>()
  for (const id of ownIds) saKeys.add(snapshot.saKeyById.get(id) ?? 'unassigned')
  const areaKeys = new Set([...saKeys].filter((k) => k !== 'unassigned'))
  const scoped = new Set(ownIds)
  for (const b of snapshot.branches) if (areaKeys.has(b.saKey)) scoped.add(b.id)
  const scopedIds = [...scoped]

  const saUuids = [...areaKeys].filter((k) => !k.startsWith('raw:'))
  const admin = createAdminClient() // for temp_out_guards only: see the header
  const [detRows, slotRows, tempRows, idofs, saRows] = await Promise.all([
    selectAllInChunks<DetRow>(scopedIds, (c) => supabase.from('detachments').select(DET_COLS).in('id', c)),
    selectAllInChunks<SlotRow>(scopedIds, (c) => supabase.from('branch_guard_slots').select(SLOT_COLS).in('detachment_id', c)),
    selectAllInChunks<TempOutRow>(scopedIds, (c) =>
      admin.from('temp_out_guards').select(TEMP_OUT_COLS).in('detachment_id', c).order('created_at', { ascending: false })),
    selectAllInChunks<IdofEntry>(scopedIds, (c) => supabase.from('idof_entries').select(IDOF_COLS).in('detachment_id', c)),
    selectAllInChunks<{ id: string; full_name: string | null }>(saUuids, (c) => supabase.from('employees').select('id, full_name').in('id', c)),
  ])

  const idofsByBranch = new Map<string, IdofEntry[]>()
  for (const e of idofs) {
    const list = idofsByBranch.get(e.detachment_id) ?? []
    list.push(e)
    idofsByBranch.set(e.detachment_id, list)
  }
  // The count ledger (saved-count stand-in for an active store no permanent IDOF covers, CLAUDE.md invariant #3) drives
  // membership, "has a post" and required; windows keep the REAL rows. (a) the IDOF read above has no date filter.
  const countLedgerFor = (b: DetRow) => {
    const rows = idofsByBranch.get(b.id) ?? []
    return countLedgerForStore(rows, { id: b.id, ds_count: b.ds_count, ns_count: b.ns_count, status: b.status, start_date: b.start_date }, idofCoversStore(rows))
  }
  // Same visibility rule as the SA pages: active stores that still carry a net authorized requirement.
  const branches = detRows.filter((b) => ACTIVE.has(b.status) && hasLiveRequirement(countLedgerFor(b), today))
  const branchById = new Map(branches.map((b) => [b.id, b]))

  const slotsByBranch = new Map<string, Map<number, SlotRow>>()
  for (const s of slotRows) {
    const m = slotsByBranch.get(s.detachment_id) ?? new Map<number, SlotRow>()
    m.set(s.slot_number, s)
    slotsByBranch.set(s.detachment_id, m)
  }
  // A slot ROW that exists is filled: set_guard_slot deletes the row on clear, and a plain guard cannot read the phone
  // column, so a phone-only slot (migration B: name NULL, number in guard_phone) looks name-less and link-less here.
  const slotView = (branchId: string, n: number): GuardManpowerSlot => {
    const s = slotsByBranch.get(branchId)?.get(n)
    return { slot: n, name: s?.guard_name ?? null, filled: !!s, isMe: !!s?.employee_id && s.employee_id === employeeId }
  }

  const saNameById = new Map(saRows.map((s) => [s.id, s.full_name ?? 'Unknown SA']))
  const grouped = groupForManpower(branches, snapshot, saNameById, UNASSIGNED_LABEL, { includeHidden: false })
    .filter((sa) => saKeys.has(sa.saKey))

  let totalRequired = 0
  let vacantLine = 0
  let vacantRelievers = 0
  const sas: GuardManpowerSa[] = grouped.map((sa) => ({
    saKey: sa.saKey,
    saLabel: sa.saLabel,
    buckets: sa.buckets.flatMap((bk): GuardManpowerBucket[] => {
      if (bk.kind === 'hidden') return []
      const first = bk.branches[0]
      const reliever = first ? slotView(first.id, 5) : { slot: 5, name: null, filled: false, isMe: false }
      if (!reliever.filled) vacantRelievers += 1
      return [{
        key: bk.kind === 'group' ? `g-${bk.ref.storeGroup}` : 'ungrouped',
        label: bk.kind === 'group' ? formatGroupLabel(bk.ref.storeGroup, bk.ref.name) : UNGROUPED_LABEL,
        reliever,
        branches: bk.branches.map((b): GuardManpowerBranch => {
          const bIdofs = idofsByBranch.get(b.id) ?? []
          const win = expectedShiftWindows(b, bIdofs, { date: today })
          const countLedger = countLedgerFor(b)
          const dsHasPost = shiftHasPost(countLedger, 'ds', today)
          const nsHasPost = cfg.showNs && shiftHasPost(countLedger, 'ns', today)
          const required = requiredGuardsForDate(countLedger, today)
          const slots = [1, 2, 3, 4].map((n) => slotView(b.id, n))
          const filled = slots.filter((s) => s.filled).length
          totalRequired += required
          vacantLine += Math.max(0, required - filled)
          return {
            id: b.id,
            name: b.name,
            singlePost: b.status === 'single_post',
            isOwnStore: ownIds.has(b.id),
            ds: dsHasPost ? { label: win.ds.rangeLabel, hours: `${fmtHrs(win.ds.hours)}h` } : null,
            ns: nsHasPost ? { label: win.ns.rangeLabel, hours: `${fmtHrs(win.ns.hours)}h` } : null,
            required,
            filled,
            slots,
            augment: cfg.augmentSlot ? slotView(b.id, 6) : null,
          }
        }),
      }]
    }),
  }))

  const tempOuts: GuardManpowerTempOut[] = tempRows
    .filter((r) => r.detachment_id != null && branchById.has(r.detachment_id))
    .map((r) => ({
      id: r.id,
      guardName: r.guard_name,
      branchName: branchById.get(r.detachment_id as string)?.name ?? null,
      startDate: r.start_date,
      endDate: r.end_date,
    }))

  return {
    groupsUnavailable: loaded === null,
    client: {
      client: cfg.client,
      label: cfg.label,
      stats: { totalBranches: branches.length, totalRequired, vacancies: vacantLine + vacantRelievers, tempOut: tempOuts.length },
      sas,
      tempOuts,
    },
  }
}
