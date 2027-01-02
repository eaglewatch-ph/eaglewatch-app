import 'server-only'
import type { SupabaseClient } from '@supabase/supabase-js'
import { addDaysPHT, phtDateOf } from '@/lib/datetime/pht'
import { chunkIds, selectAllInChunks } from '@/lib/supabase/chunked-in'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { loadSlotPhones, slotPhoneKey } from '@/lib/manpower/guard-phones'
import { guardNameLabel } from '@/lib/manpower/guard-name'
import { periodLockState } from '@/lib/dtr-scope'
import { UIR_LACKING_BELOW } from '@/lib/dmc/cell-compliance'
import { NO_FILE_FOR, type BoardExtras, type CallGuard, type UirMark } from './soundoff-board-types'
import type { DetachmentStatus, SoundoffPageData } from './soundoff-page-data'

export type BoardExtrasArgs = {
  /** The viewer's own (cookie) client: every read here is decided by their row security or an RPC that gates itself. */
  supabase: SupabaseClient
  data: Pick<SoundoffPageData, 'saSections' | 'dateValue' | 'viewing'>
  /** The sites a non-admin may file a Start or End at (empty or absent for the admin tier, which the period lock does not bind). */
  ownSiteIds?: string[]
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Client = any

const failed = <T>(part: string, fallback: T) => (error: unknown): T => {
  console.error('[soundoff-board] a part could not be checked', { reason: part, error })
  return fallback
}

/** uir_guard_day_counts answers one row per guard-day the viewer may see (0 = none filed); no row is NOT zero. */
async function uirCounts(sb: Client, guardIds: string[], dates: string[]): Promise<Map<string, number>> {
  const sorted = [...dates].sort()
  // 200 guards a call: two dates stay well under PostgREST's 1000-row answer.
  const answers = await Promise.all(chunkIds(guardIds, 200).map((ids) =>
    sb.rpc('uir_guard_day_counts', { p_guard_ids: ids, p_from: sorted[0], p_to: sorted[sorted.length - 1] })))
  const out = new Map<string, number>()
  for (const { data, error } of answers) {
    if (error || !Array.isArray(data)) throw error ?? new Error('uir_guard_day_counts returned nothing')
    for (const r of data as { guard_id: string; duty_date: string; uir_count: number }[]) out.set(`${r.guard_id}|${r.duty_date}`, Number(r.uir_count))
  }
  return out
}

/** The UIRs-required switch per store (uir_required_since_map): absent or null since = not required. */
async function requiredSince(sb: Client, storeIds: string[]): Promise<Map<string, string | null>> {
  const answers = await Promise.all(chunkIds(storeIds).map((ids) => sb.rpc('uir_required_since_map').in('detachment_id', ids)))
  const out = new Map<string, string | null>()
  for (const { data, error } of answers) {
    if (error || !Array.isArray(data)) throw error ?? new Error('uir_required_since_map returned nothing')
    for (const r of data as { detachment_id: string; since: string | null }[]) out.set(r.detachment_id, r.since)
  }
  return out
}

async function uirMarks(sb: Client, stores: DetachmentStatus[]): Promise<BoardExtras['uirMarks']> {
  const duties = stores.flatMap((d) => [d.lastNight, d.dsShift, d.nsShift].flatMap((view) => view?.duties ?? []).flatMap((duty) => {
    const key = duty.startId ?? duty.endId
    // The Start's Manila date (workDate), not the board night it is listed under.
    return key ? [{ key, storeId: d.id, guardId: duty.guardId, date: duty.workDate }] : []
  }))
  if (duties.length === 0) return {}
  const [counts, since] = await Promise.all([
    uirCounts(sb, [...new Set(duties.map((d) => d.guardId))], duties.map((d) => d.date)).catch(failed('UIR counts', null)),
    requiredSince(sb, [...new Set(duties.map((d) => d.storeId))]).catch(failed('UIR requirement', null)),
  ])
  return Object.fromEntries(duties.map((d): [string, UirMark] => {
    const from = since?.get(d.storeId) ?? null
    return [d.key, {
      date: d.date,
      count: counts?.get(`${d.guardId}|${d.date}`) ?? null,
      needed: UIR_LACKING_BELOW,
      owed: since ? from !== null && (from === '-infinity' || from <= d.date) : null,
    }]
  }))
}

function otherReports(stores: DetachmentStatus[]): BoardExtras['otherReports'] {
  const out: BoardExtras['otherReports'] = {}
  for (const d of stores) {
    const unlisted = (by: (string | null)[] | undefined, view: DetachmentStatus['lastNight']) => {
      const listed = new Set(view?.duties.map((duty) => duty.guardId))
      return (by ?? []).filter((guard) => !guard || !listed.has(guard)).length
    }
    const DS = unlisted(d.uirBy?.DS, d.dsShift)
    const NS = unlisted(d.uirBy?.NS, d.nsShift)
    const LAST = d.lastNight ? unlisted(d.uirBy?.LAST, d.lastNight) : 0
    if (DS || NS || LAST) out[d.id] = { DS, NS, ...(LAST ? { LAST } : {}) }
  }
  return out
}

/** The 7th-Day warning rows (get_current_duty_streaks, days 5 and 6), only for a streak that reaches yesterday or today. */
async function streaks(sb: Client, storeIds: string[], today: string): Promise<BoardExtras['streaks']> {
  const rows = await fetchAllRows<{ guard_id: string; current_duty_streak: number }>(
    () => sb.rpc('get_current_duty_streaks', { p_detachment_ids: storeIds, p_min_streak: 5, p_since: addDaysPHT(today, -1) })
      .order('guard_id', { ascending: true }),
    1000,
    { tiebreak: null },
  )
  return Object.fromEntries(rows.flatMap((r) => {
    const days = Number(r.current_duty_streak)
    return days === 5 || days === 6 ? [[r.guard_id, days]] : []
  }))
}

/** How far back to look for who last worked a shift here (it only orders the list). */
const LAST_WORKED_DAYS = 7

type Slot = { detachment_id: string; slot_number: number; guard_name: string | null; employee_id: string | null }
type Start = { guard_id: string; detachment_id: string; shift: string | null; submitted_at: string }

async function callGuards(sb: Client, stores: DetachmentStatus[], today: string): Promise<BoardExtras['callGuards']> {
  const wanted = stores.flatMap((d) => ([['LAST', d.lastNight], ['DS', d.dsShift], ['NS', d.nsShift]] as const)
    .flatMap(([slot, view]) => (view?.status === 'no_start' ? [{ storeId: d.id, slot }] : [])))
  if (wanted.length === 0) return {}
  const ids = [...new Set(wanted.map((w) => w.storeId))]
  const [slots, phones, starts] = await Promise.all([
    selectAllInChunks<Slot>(ids, (chunk) =>
      sb.from('branch_guard_slots').select('id, detachment_id, slot_number, guard_name, employee_id').in('detachment_id', chunk)),
    // The gated phone read the Manpower pages use: a viewer outside the gate gets no number, so the guard is left out.
    loadSlotPhones(sb, ids),
    selectAllInChunks<Start>(ids, (chunk) =>
      sb.from('guard_soundoffs').select('id, guard_id, detachment_id, shift, submitted_at')
        .in('detachment_id', chunk)
        .eq('type', 'start')
        .is('deleted_at', null)
        .gte('submitted_at', `${addDaysPHT(today, -LAST_WORKED_DAYS)}T00:00:00+08:00`)
        .lt('submitted_at', `${today}T00:00:00+08:00`)).catch(failed('last worker', [] as Start[])),
  ])
  if (phones.failed) throw new Error('guard phones could not be read')

  const out: BoardExtras['callGuards'] = {}
  for (const { storeId, slot } of wanted) {
    const shift = slot === 'DS' ? 'DS' : 'NS'
    const before = slot === 'LAST' ? addDaysPHT(today, -1) : today
    const worked = starts.filter((s) => s.detachment_id === storeId && s.shift === shift && phtDateOf(s.submitted_at) < before)
    const latest = worked.map((s) => phtDateOf(s.submitted_at)).sort().pop()
    const last = new Set(worked.filter((s) => phtDateOf(s.submitted_at) === latest).map((s) => s.guard_id))
    const list = slots
      .filter((s) => s.detachment_id === storeId)
      .sort((a, b) => a.slot_number - b.slot_number)
      .flatMap((s): CallGuard[] => {
        const phone = phones.phones.get(slotPhoneKey(storeId, s.slot_number))
        return phone && s.guard_name
          ? [{ guardId: s.employee_id ?? '', name: s.guard_name, phone, lastWorkedThisShift: !!s.employee_id && last.has(s.employee_id) }]
          : []
      })
      .sort((a, b) => Number(b.lastWorkedThisShift) - Number(a.lastWorkedThisShift))
    if (list.length > 0) out[`${storeId}:${slot}`] = list
  }
  return out
}

/** For "File for a guard": the linked posts of each store that shows the button. No phone, so the phone gate does not apply. */
async function assignedGuards(sb: Client, stores: DetachmentStatus[]): Promise<NonNullable<BoardExtras['assignedGuards']>> {
  const ids = stores
    .filter((d) => [d.lastNight, d.dsShift, d.nsShift].some((view) => view?.needsAction && !NO_FILE_FOR.includes(view.status)))
    .map((d) => d.id)
  const slots = await selectAllInChunks<Slot>(ids, (chunk) =>
    sb.from('branch_guard_slots').select('id, detachment_id, slot_number, guard_name, employee_id').in('detachment_id', chunk))
  const out: NonNullable<BoardExtras['assignedGuards']> = {}
  for (const s of slots.sort((a, b) => a.slot_number - b.slot_number)) {
    if (!s.employee_id || !s.guard_name) continue
    const list = (out[s.detachment_id] ??= [])
    // One guard can hold two posts of a store.
    if (!list.some((g) => g.guardId === s.employee_id)) list.push({ guardId: s.employee_id, name: s.guard_name })
  }
  return out
}

/** The group reliever is slot 5 of the group's first store, as on the Manpower page; a row = filled. */
async function relievers(sb: Client, firstIds: string[]): Promise<Record<string, string | null>> {
  const slots = await selectAllInChunks<{ detachment_id: string; guard_name: string | null }>(firstIds, (chunk) =>
    sb.from('branch_guard_slots').select('id, detachment_id, guard_name').eq('slot_number', 5).in('detachment_id', chunk))
  const by = new Map(slots.map((s) => [s.detachment_id, guardNameLabel(s.guard_name)]))
  return Object.fromEntries(firstIds.map((id) => [id, by.get(id) ?? null]))
}

/** periodLockState (the save action's own lock), asked once per payroll batch. Anything but 'open' offers no button. */
async function openToFile(sb: Client, siteIds: string[], date: string): Promise<NonNullable<BoardExtras['openToFile']>> {
  const dets = await selectAllInChunks<{ id: string; batch_id: string | null }>(siteIds, (chunk) =>
    sb.from('detachments').select('id, batch_id').in('id', chunk))
  const batches = new Map<string | null, string[]>()
  for (const d of dets) batches.set(d.batch_id, [...(batches.get(d.batch_id) ?? []), d.id])
  const openOn = async (day: string) => (await Promise.all([...batches.values()].map(async (ids) =>
    (await periodLockState(sb, ids[0], day)) === 'open' ? ids : []))).flat()
  const [day, lastNight] = await Promise.all([openOn(date), openOn(addDaysPHT(date, -1))])
  return { day, lastNight }
}

/** The board's side reads, once per page load. Never rejects: a part that fails is logged and reads "could not check". */
export async function loadBoardExtras({ supabase, data, ownSiteIds = [] }: BoardExtrasArgs): Promise<BoardExtras> {
  const sb = supabase as Client
  // A store can sit under more than one SA.
  const stores = [...new Map(data.saSections.flatMap((s) => s.groups.flatMap((g) => g.detachments)).map((d) => [d.id, d])).values()]
  // Streaks and who to call describe now, so only today's page asks.
  const today = data.viewing === 'today' && stores.length > 0
  // Manpower reads slot 5 of the store the group names, else its first by name (and that store leads its group here). Someone
  // who sees only part of the group may not have it on the page: then no store is read, and nothing is said.
  const firstIds = [...new Set(data.saSections.flatMap((s) => s.groups.flatMap(({ group, detachments, firstId }) => {
    const first = detachments[0]?.id
    const holds = first === (group ? group.relieverId ?? [...group.members].sort((a, b) => a.name.localeCompare(b.name))[0]?.id : firstId)
    return first && holds ? [first] : []
  })))]
  const [marks, days, call, assigned, reliever, open] = await Promise.all([
    uirMarks(sb, stores).catch(failed('UIR marks', {})),
    today ? streaks(sb, stores.map((d) => d.id), data.dateValue).catch(failed('duty streaks', {})) : {},
    today ? callGuards(sb, stores, data.dateValue).catch(failed('guards to call', {})) : {},
    assignedGuards(sb, stores).catch(failed('assigned guards', {})),
    today ? relievers(sb, firstIds).catch(failed('group relievers', {})) : {},
    ownSiteIds.length > 0 ? openToFile(sb, ownSiteIds, data.dateValue).catch(failed('open periods', { day: [], lastNight: [] })) : undefined,
  ])
  return { uirMarks: marks, otherReports: otherReports(stores), streaks: days, callGuards: call, assignedGuards: assigned, relievers: reliever, openToFile: open }
}
