// lib/timesheet/load.ts
//
// The timesheet page's reads. Server only, service role: the database functions are callable by nobody else. These functions gate nothing
// themselves: every caller has ALREADY gated the user, and passes as `actor` the user id the gate returned, never a value from the browser.
// The database then returns only what that user may see. A read that does not load throws; it never comes back as "no stores" or "no records".
import 'server-only'
import { createAdminClient } from '@/lib/supabase/admin'
import { chunkIds, runWindowed } from '@/lib/supabase/chunked-in'
import type { StoreState } from './store-state'
import type { HistoryRow, StoreRead, StoreRow } from './types'
import { toView, type StoreView } from './view'

/** timesheet_read takes at most 25 stores in one call. */
const STORES_PER_CALL = 20
const CALLS_AT_ONCE = 4

/** Every store of the list the actor may see in the half month, closed ones included (see servedStores). */
export async function loadTimesheetStores(actor: string, halfStart: string): Promise<StoreRow[]> {
  const { data, error } = await createAdminClient().rpc('timesheet_stores', { p_actor: actor, p_half_start: halfStart })
  if (error) throw new Error('timesheet stores did not load', { cause: error })
  return data as StoreRow[]
}

/** One element per asked store the actor may see, in the order asked. */
export async function loadTimesheetReads(actor: string, ids: string[], halfStart: string): Promise<StoreRead[]> {
  const admin = createAdminClient()
  const reads = await runWindowed(chunkIds([...new Set(ids)], STORES_PER_CALL), CALLS_AT_ONCE, async (chunk) => {
    const { data, error } = await admin.rpc('timesheet_read', { p_actor: actor, p_detachments: chunk, p_half_start: halfStart })
    if (error) throw new Error('timesheet reads did not load', { cause: error })
    return data as StoreRead[]
  })
  return reads.flat()
}

/** May the actor open this date at this store: the store is theirs, or they cover it that day. */
export async function mayOpenDay(actor: string, detachmentId: string, date: string): Promise<boolean> {
  const admin = createAdminClient()
  const level = await admin.rpc('timesheet_level', { p_actor: actor, p_detachment: detachmentId, p_write: false })
  if (level.error) throw new Error('timesheet rights did not load', { cause: level.error })
  if (level.data) return true
  const cover = await admin.rpc('timesheet_cover_dates', { p_actor: actor, p_detachment: detachmentId, p_from: date, p_to: date })
  if (cover.error) throw new Error('timesheet cover dates did not load', { cause: cover.error })
  return ((cover.data ?? []) as string[]).includes(date)
}

/** The history of one guard's day at the store. The database checks the actor's rights itself. */
export async function loadDayHistory(actor: string, detachmentId: string, guardId: string, date: string): Promise<HistoryRow[]> {
  const { data, error } = await createAdminClient()
    .rpc('timesheet_history', { p_actor: actor, p_detachment: detachmentId, p_guard: guardId, p_work_date: date })
  if (error) throw new Error('timesheet history did not load', { cause: error })
  return data as HistoryRow[]
}

/** By id, the names of other stores. The caller passes only ids the timesheet read left visible to the viewer. */
export async function loadStoreNames(ids: string[]): Promise<Record<string, string>> {
  if (!ids.length) return {}
  const { data, error } = await createAdminClient().from('detachments').select('id, name').in('id', ids)
  if (error) throw new Error('store names did not load', { cause: error })
  return Object.fromEntries((data ?? []).map((d) => [d.id, d.name]))
}

/** Whether the store is typed by hand to compare: it has no Copy. The caller has already read the store as the actor. */
export async function loadCompare(detachmentId: string): Promise<boolean> {
  const { data, error } = await createAdminClient()
    .from('timesheet_compare_stores').select('detachment_id').eq('detachment_id', detachmentId).maybeSingle()
  if (error) throw new Error('compare stores did not load', { cause: error })
  return !!data
}

/** The name on a user account, for who saved a day. */
export async function loadUserName(userId: string): Promise<string | null> {
  const { data, error } = await createAdminClient().from('profiles').select('full_name').eq('id', userId).maybeSingle()
  if (error) throw new Error('user name did not load', { cause: error })
  return data?.full_name ?? null
}

/**
 * The view of one read with what it names: who checked and copied, the other store of a two-store question (only ids the read left
 * visible) and the compare switch. A covering SA gets none of these.
 */
export async function loadStoreView(read: StoreRead, state: StoreState): Promise<StoreView> {
  if (read.level === 'cover') return toView(read, state)
  const { period, requests } = read.facts
  const people = [period?.checked_by, period?.copied_by].flatMap((id) => (id ? [id] : []))
  const stores = requests.flatMap((q) => (q.kind === 'two_stores' && q.status !== 'answered'
    ? [q.detachment_id, q.other_detachment_id].flatMap((id) => (id && id !== read.detachment_id ? [id] : []))
    : []))
  const [named, storeNames, compare] = await Promise.all([
    Promise.all([...new Set(people)].map(async (id) => [id, await loadUserName(id)] as const)),
    loadStoreNames([...new Set(stores)]),
    loadCompare(read.detachment_id),
  ])
  return toView(read, state, {
    people: Object.fromEntries(named.flatMap(([id, name]) => (name ? [[id, name]] : []))), stores: storeNames, compare,
  })
}
