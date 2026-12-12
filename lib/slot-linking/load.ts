// Server-side worklist assembly. Called from slot-linking-actions.ts on
// panel expand — never on page load, and its employee pool never reaches
// the browser (only the computed rows do).
import type { SupabaseClient } from '@supabase/supabase-js'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { loadSlotPhones, loadTempOutPhones, withSlotPhones, withTempOutPhones } from '@/lib/manpower/guard-phones'
import { loadAllEmployeePii } from '@/lib/employees/pii-lookup'
import { todayPHT, addDaysPHT } from '@/lib/datetime/pht'
import {
  buildCandidates, tierOf, preparePool, hasNameSignal, nameAgreement, slotPhoneOf,
  DUTY_WINDOW_DAYS,
  type Candidate, type PoolEmployee, type SlotContext, type Tier,
} from './match-pure'

export interface WorklistRow {
  kind: 'slot' | 'temp_out'
  /** slot: `${detachmentId}:${slotNumber}` · temp_out: row id */
  rowId: string
  detachmentId: string | null
  slotNumber: number | null
  tempOutId: string | null
  storeName: string
  clientName: string
  typedName: string
  /** The stored guard_name verbatim (NULL stays null; `typedName` shows it as ''). With `typedPhone` it is the
   *  identity the user saw, passed back as the compare-and-swap expectation the database compares verbatim. */
  rawGuardName: string | null
  typedPhone: string | null
  tier: Tier
  candidates: Candidate[]
}

interface SlotRow {
  detachment_id: string
  slot_number: number
  guard_name: string | null
  guard_phone: string | null
  employee_id: string | null
}
interface TempOutRow {
  id: string
  detachment_id: string | null
  guard_name: string | null
  guard_phone: string | null
}
interface DetRow { id: string; name: string; client_id: string | null; store_group: number | null; clients: { name: string } | null }
interface DutyRow { employee_id: string; detachment_id: string; days: number }

/** Reliever sibling sets: `${clientId}:${storeGroup}` → detachment ids, grouped by the STORED
 *  number (no renumbering here) and only for the involved clients. Ungrouped rows are skipped. */
export function groupMembersFrom(
  rows: ReadonlyArray<{ id: string; client_id: string | null; store_group: number | null }>,
  clientIds: ReadonlySet<string>,
): Map<string, string[]> {
  const groupMembers = new Map<string, string[]>()   // `${clientId}:${storeGroup}` → det ids
  for (const d of rows) {
    if (d.store_group == null || d.client_id == null || !clientIds.has(d.client_id)) continue
    const key = `${d.client_id}:${d.store_group}`
    const list = groupMembers.get(key) ?? []
    list.push(d.id)
    groupMembers.set(key, list)
  }
  return groupMembers
}

/**
 * The candidate pool is EVERY employee (~11.3k) — terminated records included,
 * because the panel deliberately surfaces them as a "Blocked" candidate so the
 * admin can see the typed name IS a real person who has left.
 *
 * PostgREST caps a response at 1000 rows, so that is 12 pages. `fetchAllRows`
 * walks them nose-to-tail, which is ~12 serial round-trips and the single
 * biggest chunk of the panel's open time. Nothing here depends on the previous
 * page, so fetch a window of pages at once instead; ordering by `id` keeps
 * OFFSET paging stable exactly as `fetchAllRows`' tiebreak does.
 */
type PoolRow = Omit<PoolEmployee, 'contact_number'>

async function fetchPool(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  supa: any,
): Promise<PoolRow[]> {
  const PAGE = 1000
  const WINDOW = 4
  const out: PoolRow[] = []
  for (let from = 0; ; from += PAGE * WINDOW) {
    const pages = await Promise.all(
      Array.from({ length: WINDOW }, (_, i) => from + i * PAGE).map(async (start) => {
        const { data, error } = await supa
          .from('employees')
          .select('id, full_name, guard_code, status, detachment_id')
          .order('id', { ascending: true })
          .range(start, start + PAGE - 1)
        if (error) throw error
        return (data ?? []) as PoolRow[]
      }),
    )
    for (const p of pages) out.push(...p)
    // A short page means we reached the end of the table inside this window.
    if (pages.some((p) => p.length < PAGE)) return out
  }
}

export async function loadUnlinkedWorklist(supabase: SupabaseClient): Promise<WorklistRow[]> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const supa = supabase as any

  const hasText = (v: string | null) => !!v && v.trim() !== ''

  // ALL slot rows, not just unlinked ones — the linked rows are evidence: an
  // employee already linked as a group's reliever on a sibling branch, or the
  // same typed phone already linked to somebody, resolves the nameless rows.
  // Phone columns are closed to the session client (migration F2); the phones come from the gated RPCs and are joined on
  // (detachment_id, slot_number) / id. The worklist matches on phones, so an unreadable phone FAILS the load (loadWorklist
  // reports it) instead of presenting every row as phone-less.
  const [slotNameRows, tempOutNameRows, poolRows, slotPhoneLoad, tempPhoneLoad] = await Promise.all([
    fetchAllRows<Omit<SlotRow, 'guard_phone'>>(() =>
      supa.from('branch_guard_slots')
        .select('id, detachment_id, slot_number, guard_name, employee_id'), 1000),
    fetchAllRows<Omit<TempOutRow, 'guard_phone'>>(() =>
      supa.from('temp_out_guards')
        .select('id, detachment_id, guard_name')
        .is('employee_id', null), 1000),
    fetchPool(supa),
    loadSlotPhones(supa),
    loadTempOutPhones(supa),
  ])
  if (slotPhoneLoad.failed || tempPhoneLoad.failed) throw new Error('guard phone read failed')
  const allSlotRows: SlotRow[] = withSlotPhones(slotNameRows, slotPhoneLoad.phones)
  const tempOutsRaw: TempOutRow[] = withTempOutPhones(tempOutNameRows, tempPhoneLoad.phones)

  // contact_number is closed to `authenticated` by the employees column
  // grant. preparePool normalizes it into a match SIGNAL for every pool
  // employee (phoneMatch/phoneUnique/phoneSuspect below), not just a
  // rendered field, so it has to be present for the WHOLE ~11.3k pool before
  // matching runs — there is no post-match subset to enrich instead. This
  // panel is admin-only (loadWorklist's adminGate() in slot-linking-actions.ts).
  //
  // The UNFILTERED variant: `fetchPool` above is the whole employees table, so
  // asking by id would chunk ~11.3k ids into ~227 concurrent `.in()` requests
  // per render. Paging the table costs ~12 reads instead.
  const piiByEmployee = await loadAllEmployeePii(
    ['contact_number'],
    "adminGate() in loadWorklist() (slot-linking-actions.ts)",
  )
  const pool: PoolEmployee[] = poolRows.map((e) => ({
    ...e,
    contact_number: piiByEmployee.get(e.id)?.contact_number ?? null,
  }))

  const slots = allSlotRows.filter((s) =>
    s.employee_id == null && (hasText(s.guard_name) || hasText(s.guard_phone)))
  const linkedSlots = allSlotRows.filter((s) => s.employee_id != null)
  const tempOuts = tempOutsRaw.filter((t) => hasText(t.guard_name) || hasText(t.guard_phone))

  // Parse every employee's name once up front — buildCandidates is called
  // once per slot/temp-out row, and re-tokenizing the full ~11k pool on
  // every one of those calls is the perf trap preparePool exists to avoid.
  const preparedPool = preparePool(pool)

  // branch_guard_slots has NO declared FK — embeds don't work; fetch dets separately.
  const detIds = Array.from(new Set([
    ...slots.map((s) => s.detachment_id),
    ...tempOuts.map((t) => t.detachment_id).filter((x): x is string => !!x),
  ]))
  // ONE detachments read feeds both the slot rows' branch lookup and the reliever
  // sibling sets, so a branch's group number and its group's membership can never
  // come from two generations straddling a renumber (spec §7.2). ~640 rows org-wide.
  const allDets = await fetchAllRows<DetRow>(() =>
    supa.from('detachments').select('id, name, client_id, store_group, clients(name)'))
  const detIdSet = new Set(detIds)
  const dets = allDets.filter((d) => detIdSet.has(d.id))
  const detById = new Map(dets.map((d) => [d.id, d]))

  // Duty evidence: reuse the existing aggregate RPC once per client (≤ a handful).
  const clientIds = Array.from(new Set(dets.map((d) => d.client_id).filter((x): x is string => !!x)))
  const end = todayPHT()
  const start = addDaysPHT(end, -DUTY_WINDOW_DAYS)
  const dutyDays = new Map<string, number>()
  await Promise.all(clientIds.map(async (clientId) => {
    const { data } = await supa.rpc('client_exam_duty_stores', {
      p_client_id: clientId, p_start: start, p_end: end,
    })
    for (const r of (data ?? []) as DutyRow[]) {
      dutyDays.set(`${r.employee_id}:${r.detachment_id}`, Number(r.days))
    }
  }))

  // Store-group membership for reliever scope. A Group Reliever (slot 5)
  // rotates across every branch of its store group, so evidence must span the
  // group. Taken from the single detachments read above.
  const groupMembers = groupMembersFrom(allDets, new Set(clientIds))
  const scopeFor = (detId: string, slotNumber: number | null): string[] => {
    if (slotNumber !== 5) return [detId]
    const det = detById.get(detId)
    const siblings = det?.client_id != null && det.store_group != null
      ? groupMembers.get(`${det.client_id}:${det.store_group}`)
      : undefined
    return siblings && siblings.length > 0 ? siblings : [detId]
  }

  // Linked-row evidence indexes.
  const linkedRelieversByDet = new Map<string, Set<string>>() // det id → employees linked on its slot 5
  const linkedByPhone = new Map<string, Set<string>>()        // normalized typed phone → linked employees
  for (const s of linkedSlots) {
    if (s.slot_number === 5) {
      if (!linkedRelieversByDet.has(s.detachment_id)) linkedRelieversByDet.set(s.detachment_id, new Set())
      linkedRelieversByDet.get(s.detachment_id)!.add(s.employee_id!)
    }
    const p = slotPhoneOf({ guardName: s.guard_name, guardPhone: s.guard_phone, detachmentId: null })
    if (p) {
      if (!linkedByPhone.has(p)) linkedByPhone.set(p, new Set())
      linkedByPhone.get(p)!.add(s.employee_id!)
    }
  }

  // A typed phone appearing on a sibling slot of the SAME branch under a
  // DIFFERENT typed name is copy-paste noise (live case: McDo Blue Ridge slot 5
  // "Sevoba, Radira" carries slot 1's phone, which belongs to slot 1's guard).
  const slotsByDet = new Map<string, SlotRow[]>()
  for (const s of allSlotRows) {
    if (!slotsByDet.has(s.detachment_id)) slotsByDet.set(s.detachment_id, [])
    slotsByDet.get(s.detachment_id)!.push(s)
  }
  const phoneSuspectFor = (row: SlotRow): boolean => {
    const phone = slotPhoneOf({ guardName: row.guard_name, guardPhone: row.guard_phone, detachmentId: null })
    if (!phone) return false
    return (slotsByDet.get(row.detachment_id) ?? []).some((other) =>
      other.slot_number !== row.slot_number &&
      slotPhoneOf({ guardName: other.guard_name, guardPhone: other.guard_phone, detachmentId: null }) === phone &&
      hasNameSignal(row.guard_name) && hasNameSignal(other.guard_name) &&
      nameAgreement(row.guard_name, other.guard_name) < 0.5)
  }

  const emptySet: ReadonlySet<string> = new Set()
  const rows: WorklistRow[] = []
  for (const s of slots) {
    const det = detById.get(s.detachment_id)
    const scope = scopeFor(s.detachment_id, s.slot_number)
    const linkedRelieverIds = s.slot_number === 5
      ? new Set(scope.flatMap((detId) => [...(linkedRelieversByDet.get(detId) ?? emptySet)]))
      : emptySet
    const phone = slotPhoneOf({ guardName: s.guard_name, guardPhone: s.guard_phone, detachmentId: null })
    const context: SlotContext = {
      scopeDetachmentIds: scope,
      linkedRelieverIds,
      linkedSamePhoneIds: (phone && linkedByPhone.get(phone)) || emptySet,
      phoneSuspect: phoneSuspectFor(s),
    }
    const candidates = buildCandidates(
      { guardName: s.guard_name, guardPhone: s.guard_phone, detachmentId: s.detachment_id },
      preparedPool, dutyDays, context,
    )
    rows.push({
      kind: 'slot',
      rowId: `${s.detachment_id}:${s.slot_number}`,
      detachmentId: s.detachment_id,
      slotNumber: s.slot_number,
      tempOutId: null,
      storeName: det?.name ?? 'Unknown store',
      clientName: det?.clients?.name ?? '—',
      typedName: s.guard_name ?? '',
      rawGuardName: s.guard_name,
      typedPhone: s.guard_phone,
      tier: tierOf(candidates, { hasNameSignal: hasNameSignal(s.guard_name) }),
      candidates,
    })
  }
  for (const t of tempOuts) {
    const det = t.detachment_id ? detById.get(t.detachment_id) : undefined
    const phone = slotPhoneOf({ guardName: t.guard_name, guardPhone: t.guard_phone, detachmentId: null })
    const context: SlotContext = {
      scopeDetachmentIds: t.detachment_id ? [t.detachment_id] : [],
      linkedRelieverIds: emptySet,
      linkedSamePhoneIds: (phone && linkedByPhone.get(phone)) || emptySet,
      phoneSuspect: false,
    }
    const candidates = buildCandidates(
      { guardName: t.guard_name, guardPhone: t.guard_phone, detachmentId: t.detachment_id },
      preparedPool, dutyDays, context,
    )
    rows.push({
      kind: 'temp_out',
      rowId: t.id,
      detachmentId: t.detachment_id,
      slotNumber: null,
      tempOutId: t.id,
      storeName: det?.name ?? 'No branch',
      clientName: det?.clients?.name ?? '—',
      typedName: t.guard_name ?? '',
      rawGuardName: t.guard_name,
      typedPhone: t.guard_phone,
      tier: tierOf(candidates, { hasNameSignal: hasNameSignal(t.guard_name) }),
      candidates,
    })
  }

  const tierRank: Record<Tier, number> = { strong: 0, suggested: 1, none: 2 }
  rows.sort((a, b) =>
    tierRank[a.tier] - tierRank[b.tier] ||
    a.clientName.localeCompare(b.clientName) ||
    a.storeName.localeCompare(b.storeName))
  return rows
}
