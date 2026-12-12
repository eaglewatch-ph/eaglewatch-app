// Guard phone numbers are closed to column SELECT for `authenticated` (migration F2). The only ways to read them are
// the gated display RPCs below; a caller outside the gate gets ZERO rows (no error), which these helpers surface as
// "no phone" (a missing map entry). A failed call returns `failed: true` with an empty map (never raw error text), so
// a page degrades visibly instead of crashing, and an edit form can tell "unknown" from "no phone".
import type { SupabaseClient } from '@supabase/supabase-js'

const PAGE = 1000
/** guard_slot_history_phones raises above this many ids per call. */
export const HISTORY_PHONE_IDS_PER_CALL = 1000

export interface PhoneLoad<V> { phones: Map<string, V>; failed: boolean }

export const slotPhoneKey = (detachmentId: string, slotNumber: number) => `${detachmentId}:${slotNumber}`

// The client is typed loosely at the Supabase boundary (the RPCs are not in the generated types).
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type RpcBuilder = any
type Client = Pick<SupabaseClient, 'rpc'> | { rpc: (fn: string, args?: Record<string, unknown>) => RpcBuilder }
const rpc = (client: Client, fn: string, args?: Record<string, unknown>): RpcBuilder =>
  (client as { rpc: (fn: string, args?: Record<string, unknown>) => RpcBuilder }).rpc(fn, args)

/** Pages `.range()` windows (explicit order is the RPC builder's job) until a short page; null = a call failed. */
async function pageRpc<R>(
  build: (from: number, to: number) => PromiseLike<{ data: unknown; error: unknown }>,
): Promise<R[] | null> {
  const out: R[] = []
  for (let from = 0; ; from += PAGE) {
    let res: { data: unknown; error: unknown }
    try {
      res = await build(from, from + PAGE - 1)
    } catch {
      return null
    }
    if (res.error) return null
    const rows = (res.data ?? []) as R[]
    out.push(...rows)
    if (rows.length < PAGE) return out
  }
}

function failedLoad<V>(): PhoneLoad<V> {
  console.error('[guard-phones] phone read failed')
  return { phones: new Map(), failed: true }
}

/** Phones of occupied slots, keyed `${detachmentId}:${slotNumber}`. `detachmentIds` = null/undefined reads every slot. */
export async function loadSlotPhones(client: Client, detachmentIds?: readonly string[] | null): Promise<PhoneLoad<string>> {
  const rows = await pageRpc<{ detachment_id: string; slot_number: number; guard_phone: string | null }>((from, to) =>
    rpc(client, 'branch_guard_slot_phones', { p_detachment_ids: detachmentIds ?? null })
      .order('detachment_id', { ascending: true })
      .order('slot_number', { ascending: true })
      .range(from, to))
  if (!rows) return failedLoad()
  const phones = new Map<string, string>()
  for (const r of rows) if (r.guard_phone != null) phones.set(slotPhoneKey(r.detachment_id, r.slot_number), r.guard_phone)
  return { phones, failed: false }
}

/** Phones of temp-out rows, keyed by row id. */
export async function loadTempOutPhones(client: Client): Promise<PhoneLoad<string>> {
  const rows = await pageRpc<{ id: string; guard_phone: string | null }>((from, to) =>
    rpc(client, 'temp_out_guard_phones').order('id', { ascending: true }).range(from, to))
  if (!rows) return failedLoad()
  const phones = new Map<string, string>()
  for (const r of rows) if (r.guard_phone != null) phones.set(r.id, r.guard_phone)
  return { phones, failed: false }
}

export interface HistoryPhones { old: string | null; new: string | null }

/** Phones of history lines already selected (any number of ids; called in windows of HISTORY_PHONE_IDS_PER_CALL). */
export async function loadSlotHistoryPhones(client: Client, historyIds: readonly string[]): Promise<PhoneLoad<HistoryPhones>> {
  const phones = new Map<string, HistoryPhones>()
  const ids = Array.from(new Set(historyIds))
  for (let i = 0; i < ids.length; i += HISTORY_PHONE_IDS_PER_CALL) {
    const chunk = ids.slice(i, i + HISTORY_PHONE_IDS_PER_CALL)
    const rows = await pageRpc<{ id: string; old_guard_phone: string | null; new_guard_phone: string | null }>((from, to) =>
      rpc(client, 'guard_slot_history_phones', { p_ids: chunk }).order('id', { ascending: true }).range(from, to))
    if (!rows) return failedLoad()
    for (const r of rows) phones.set(r.id, { old: r.old_guard_phone ?? null, new: r.new_guard_phone ?? null })
  }
  return { phones, failed: false }
}

/**
 * Phones for the guard picker, keyed by employee id: only the current guards whose client the caller may edit right now. The
 * database decides in the same statement that reads the number (guard_picker_phones), so there is no client list to go stale.
 */
export async function loadGuardPickerPhones(client: Client): Promise<PhoneLoad<string>> {
  const rows = await pageRpc<{ employee_id: string; contact_number: string | null }>((from, to) =>
    rpc(client, 'guard_picker_phones', { p_employee_id: null }).order('employee_id', { ascending: true }).range(from, to))
  if (!rows) return failedLoad()
  const phones = new Map<string, string>()
  for (const r of rows) if (r.contact_number != null) phones.set(r.employee_id, r.contact_number)
  return { phones, failed: false }
}

/** Adds `guard_phone` (null when the map has none: absent, or the caller is outside the gate) to slot rows. */
export function withSlotPhones<T extends { detachment_id: string; slot_number: number }>(
  rows: readonly T[],
  phones: ReadonlyMap<string, string>,
): Array<T & { guard_phone: string | null }> {
  return rows.map((r) => ({ ...r, guard_phone: phones.get(slotPhoneKey(r.detachment_id, r.slot_number)) ?? null }))
}

/** Adds `guard_phone` to temp-out rows by id. */
export function withTempOutPhones<T extends { id: string }>(
  rows: readonly T[],
  phones: ReadonlyMap<string, string>,
): Array<T & { guard_phone: string | null }> {
  return rows.map((r) => ({ ...r, guard_phone: phones.get(r.id) ?? null }))
}

/** Slot + temp-out phones for a page that renders both (one failure flag: either read failing hides phones). */
export async function loadManpowerPhones(client: Client): Promise<{
  slotPhones: Map<string, string>
  tempOutPhones: Map<string, string>
  failed: boolean
}> {
  const [slots, temps] = await Promise.all([loadSlotPhones(client), loadTempOutPhones(client)])
  return { slotPhones: slots.phones, tempOutPhones: temps.phones, failed: slots.failed || temps.failed }
}
