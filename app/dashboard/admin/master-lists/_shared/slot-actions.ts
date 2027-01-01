'use server'

import { revalidatePath } from 'next/cache'
import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { requireSaOrAdmin } from '@/lib/auth'
import { requireSectionEdit, assertSectionView } from '@/lib/admin-rbac/require'
import { gate as rateGate, rateLimitError } from '@/lib/rate-limit/wrap'
import { getManpowerEditableDetachmentIds } from '@/lib/dtr-scope'
import { isPermanentOutStatus } from '@/lib/employee-statuses'
import { loadOneEmployeePii } from '@/lib/employees/pii-lookup'
import { activeGuards } from './guard-options-loader'
import { loadSlotPhones, loadSlotHistoryPhones, slotPhoneKey } from '@/lib/manpower/guard-phones'
import { readFailed } from '@/lib/sa-payroll/read-failed'

const PATHS = [
  '/dashboard/admin/master-lists/stores',
  '/dashboard/reports/securityassistant/mcdonalds/manpower',
  '/dashboard/reports/securityassistant/planet-sports/manpower',
]

function revalidateAll() {
  PATHS.forEach((p) => revalidatePath(p))
}

// Edit gate: admin always passes; SAs must own the detachment in
// detachment_supervisors. Throws on either failure path so the caller
// returns a 500 / React error boundary instead of silently no-op'ing
// (which would feel like a save that didn't take).
async function requireSlotEditAccess(detachmentId: string): Promise<{
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  supabase: any
  userId: string
  isAdmin: boolean
}> {
  const access = await requireSaOrAdmin()
  const supabase = await createClient()
  if (!access.isAdmin) {
    const allowed = await getManpowerEditableDetachmentIds(supabase, access.userId, false)
    if (!allowed || !allowed.includes(detachmentId)) {
      throw new Error('Forbidden: this detachment is not in your scope.')
    }
  }
  return { supabase, userId: access.userId, isAdmin: access.isAdmin }
}

export interface SlotHistoryRow {
  id: string
  slot_number: number
  action: string
  old_guard_name: string | null
  old_guard_phone: string | null
  new_guard_name: string | null
  new_guard_phone: string | null
  changed_at: string
  /** The gated phone read failed: the phones above are unknown (null), not empty. */
  phones_unavailable?: boolean
}

export interface RecentStarter {
  guardId: string
  lastStartAt: string
}

const RECENT_START_MS = 14 * 24 * 60 * 60 * 1000

export interface SaveSlotOptions {
  /**
   * Revalidate the three manpower paths when the write lands. Default true.
   *
   * Pass `false` from a caller that writes MANY slots in a row (the unlinked
   * worklist panel). `revalidatePath` on the page you are currently on makes
   * Next re-render the whole route tree and stream it back as part of the
   * action response (`skipFlight: !workStore.pathWasRevalidated` in Next's
   * action handler) — on this page that is 223 branches, the IDOF ledger, the
   * ~1.7k-guard picker roster and ~1.1k slot cells, per click. A batch caller
   * revalidates ONCE at the end of the run instead (see
   * `revalidateManpowerPaths` in slot-linking-actions.ts).
   */
  revalidate?: boolean
}

/** What a slot holds, as the cell / undo history read it. Passed verbatim as a compare-and-swap expectation. */
export type SlotGuard = { name: string | null; phone: string | null; employeeId: string | null }

export type SlotWriteStatus = 'saved' | 'cleared' | 'unchanged' | 'stale'

/**
 * What a save answered: the status plus the slot identity it WROTE (trimmed typed values, or the employee's canonical
 * name / phone, exactly what the database now holds). Undo / redo expect this, not what the user typed or picked.
 */
export type SaveSlotResult =
  | { status: SlotWriteStatus; persisted: SlotGuard }
  /**
   * The pick limit refused: nothing was written. Returned, not thrown, because production redacts a thrown server-action error
   * to "outcome unknown" (the cell would say "may already be saved" and undo / redo would drop the op); `message` is the wait text.
   */
  | { status: 'rate_limited'; message: string; retryAfter: number }

export interface SaveSlotExpectOptions extends SaveSlotOptions {
  /**
   * The slot contents the caller last saw. When given, the write only lands if the slot still holds exactly this
   * (compared verbatim in the database, same transaction as the write); otherwise nothing changes and the call
   * resolves `'stale'`. Omit it for a plain "set this value" (the user is typing a new one).
   */
  expect?: SlotGuard
}

function expectArgs(expectation: SlotGuard | undefined) {
  return expectation
    ? {
        p_check_current: true,
        p_cur_employee_id: expectation.employeeId,
        p_cur_name: expectation.name,
        p_cur_phone: expectation.phone,
      }
    : {}
}

function asWriteStatus(data: unknown): SlotWriteStatus | null {
  return data === 'saved' || data === 'cleared' || data === 'unchanged' || data === 'stale' ? data : null
}

export async function saveSlot(
  detachmentId: string,
  slotNumber: number,
  guardName: string | null,
  /**
   * Tri-state. A string = set this phone, null = intentional clear, `undefined` = KEEP the stored phone (the caller could
   * not read it, so it must not be submitted as a clear). A picked employee always wins: the phone is then the employee's.
   */
  guardPhone: string | null | undefined,
  employeeId?: string | null,
  opts?: SaveSlotExpectOptions,
): Promise<SaveSlotResult> {
  // requireSlotEditAccess is shared with getSlotHistory (a read), so the
  // classification gate is added here at each write export instead of inside
  // the helper — gating the helper itself would also gate the read, which
  // design doc §5c says must stay on its existing requireSaOrAdmin() only.
  const { supabase, userId, isAdmin } = await requireSlotEditAccess(detachmentId)
  const gate = await requireSectionEdit('master-lists')
  if (!gate.ok) throw new Error(gate.error)
  // Picking an employee copies that guard's number into the slot (#2448, decision F): bounded per user. The history row each pick
  // writes is the audit trail. Not for the admin tier: it reads every number anyway, and the bulk worklist (slot-linking-actions)
  // links many slots in a row under its own slot_link limit.
  if (employeeId && !isAdmin) {
    const limit = await rateGate('slot_guard_pick', `user:${userId}`, {
      userId,
      resourceType: 'branch_guard_slots',
      resourceId: `${detachmentId}:${slotNumber}`,
      // This path copies a guard's number: a counter that cannot confirm the reservation refuses the pick instead of lifting the cap.
      failClosed: true,
    })
    if (!limit.allowed) {
      const refusal = rateLimitError(limit, 'slot_guard_pick')
      return { status: 'rate_limited', message: refusal.message, retryAfter: refusal.retryAfter }
    }
  }

  const name = guardName?.trim() || null
  const phone = guardPhone === undefined ? null : guardPhone?.trim() || null

  // The employee override comes FIRST: a picked employee's contact number is the phone (keep = false). The keep path
  // applies only to a typed save whose phone the caller did not send.
  const keepPhone = guardPhone === undefined && !employeeId

  // If employee selected, pull authoritative name/phone from employees table
  let resolvedName = name
  let resolvedPhone = phone
  if (employeeId) {
    // supabase-js resolves with { error }: a read failure must not look like "no such employee".
    const { data: emp, error: empError } = await supabase
      .from('employees')
      .select('full_name, employee_type, status')
      .eq('id', employeeId)
      .maybeSingle()
    if (empError) throw new Error('Could not check the employee record — try again.')
    if (!emp) throw new Error('This employee record is missing — pick another record.')
    // The picker lists current guards only (guard-options-loader `activeGuards`). The foreign key and the read policy admit any
    // employee, so an SA must not get a non-guard's or a terminated employee's number copied into its slot (#2448).
    const eligibility = emp as { employee_type: string | null; status: string | null }
    if (!isAdmin && (eligibility.employee_type !== 'guard' || isPermanentOutStatus(eligibility.status))) {
      throw new Error('This employee is not a current guard — pick another record.')
    }
    // Trimmed here, once, so the value sent and the value reported back are the same (the database's btrim is then a no-op).
    resolvedName = (emp as { full_name: string | null }).full_name?.trim() || null
    // contact_number is closed to `authenticated` by the employees column
    // grant — read separately; requireSlotEditAccess() above already gated
    // this write.
    const piiGate = 'requireSlotEditAccess() above in saveSlot'
    if (isAdmin) {
      resolvedPhone = (await loadOneEmployeePii(employeeId, ['contact_number'], piiGate))?.contact_number?.trim() || null
    } else {
      // The eligibility read above and this number are separate statements: HR can dismiss the guard (and change the number) between them.
      // So the SA's number is read WITH the picker's current-guard predicate and this one id: a guard no longer eligible when the read runs
      // yields no row, and the same refusal, with nothing stored or returned.
      const row = await loadOneEmployeePii(employeeId, ['contact_number'], piiGate, activeGuards)
      if (!row) throw new Error('This employee is not a current guard — pick another record.')
      resolvedPhone = row.contact_number?.trim() || null
    }
  }

  // ONE database call: the slot write and its history row commit together (or neither does), under the
  // caller's own RLS (set_guard_slot is SECURITY INVOKER). It also decides assign / reassign / remove.
  const { data, error } = await supabase.rpc('set_guard_slot', {
    p_detachment_id: detachmentId,
    p_slot: slotNumber,
    p_name: resolvedName,
    p_phone: resolvedPhone,
    p_employee_id: employeeId ?? null,
    ...expectArgs(opts?.expect),
    ...(keepPhone ? { p_keep_phone: true } : {}),
  })
  // 40001 / 55P03 = a serialization clash, the slot lock timed out, or a locked slot's phone could not be read: nothing was written, retry.
  if (error) throw new Error('Could not save the slot — try again.')
  const status = asWriteStatus(data)
  if (!status) throw new Error('Could not save the slot — try again.')

  if (status !== 'stale' && opts?.revalidate !== false) revalidateAll()

  if (keepPhone) {
    // The slot kept a phone this action never read. What undo / redo must expect is what the database holds NOW, so read it
    // back through the gated reader; a save whose phone cannot be read back registers no undo (the caller records nothing
    // when this throws — the write itself already landed and the page was revalidated above).
    if (status === 'saved') {
      const back = await loadSlotPhones(supabase, [detachmentId])
      if (back.failed) throw new Error('The slot was saved, but its phone could not be read back — refresh and check it.')
      resolvedPhone = back.phones.get(slotPhoneKey(detachmentId, slotNumber)) ?? null
    }
    // 'cleared' removed the row (no phone left); 'unchanged' / 'stale' wrote nothing and records no undo.
  }
  // The canonical phone goes back only for a write that landed (the slot is then the caller's own, readable anyway): a 'stale' or
  // 'unchanged' answer must not hand an SA the number of a guard it picked into a slot it did not change (#2448).
  return { status, persisted: { name: resolvedName, phone: status === 'saved' ? resolvedPhone : null, employeeId: employeeId ?? null } }
}

export async function clearSlot(
  detachmentId: string,
  slotNumber: number,
  opts?: SaveSlotExpectOptions,
): Promise<'cleared' | 'unchanged' | 'stale'> {
  const { supabase } = await requireSlotEditAccess(detachmentId)
  const gate = await requireSectionEdit('master-lists')
  if (!gate.ok) throw new Error(gate.error)

  // An all-NULL target clears. The database verifies the row was really deleted (an RLS-hidden row raises
  // instead of resolving as "cleared") and writes the history row in the same transaction.
  const { data, error } = await supabase.rpc('set_guard_slot', {
    p_detachment_id: detachmentId,
    p_slot: slotNumber,
    p_name: null,
    p_phone: null,
    p_employee_id: null,
    ...expectArgs(opts?.expect),
  })
  if (error) throw new Error('Could not clear the slot — try again.')
  if (data !== 'cleared' && data !== 'unchanged' && data !== 'stale') throw new Error('Could not clear the slot — try again.')

  if (data !== 'stale' && opts?.revalidate !== false) revalidateAll()
  return data
}

export type MoveSlotResult =
  | { status: 'moved'; displaced: SlotGuard | null }
  | { status: 'stale' | 'same_slot' }

/**
 * Swap / move the guard in `fromSlot` to `toSlot` (the guard that was in `toSlot`, if any, goes to `fromSlot`) as ONE
 * compare-and-swap database call: `expect.src` must still be in `fromSlot` and, when `expect.dst` is passed (`null`
 * = "was empty"), `toSlot` must still hold it, otherwise nothing changes and it resolves `'stale'`.
 */
export async function moveSlot(
  detachmentId: string,
  fromSlot: number,
  toSlot: number,
  expect: { src: SlotGuard; dst?: SlotGuard | null },
): Promise<MoveSlotResult> {
  if (fromSlot === toSlot) return { status: 'same_slot' }
  const { supabase } = await requireSlotEditAccess(detachmentId)
  const gate = await requireSectionEdit('master-lists')
  if (!gate.ok) throw new Error(gate.error)

  const checkDst = expect.dst !== undefined
  const { data, error } = await supabase.rpc('move_guard_slot', {
    p_detachment_id: detachmentId,
    p_from: fromSlot,
    p_to: toSlot,
    p_src_employee_id: expect.src.employeeId,
    p_src_name: expect.src.name,
    p_src_phone: expect.src.phone,
    p_check_dst: checkDst,
    ...(checkDst
      ? {
          p_dst_employee_id: expect.dst?.employeeId ?? null,
          p_dst_name: expect.dst?.name ?? null,
          p_dst_phone: expect.dst?.phone ?? null,
        }
      : {}),
  })
  if (error) throw new Error('Could not move the guard — try again.')

  const result = data as { status?: unknown; displaced?: { employee_id: string | null; guard_name: string | null; guard_phone: string | null } | null } | null
  if (result?.status === 'stale' || result?.status === 'same_slot') return { status: result.status }
  if (result?.status !== 'moved') throw new Error('Could not move the guard — try again.')

  revalidateAll()
  const d = result.displaced
  return {
    status: 'moved',
    displaced: d ? { employeeId: d.employee_id ?? null, name: d.guard_name ?? null, phone: d.guard_phone ?? null } : null,
  }
}

export async function getSlotHistory(detachmentId: string): Promise<SlotHistoryRow[]> {
  // Read, but it returns guard names AND phone numbers, so it takes the same
  // gate as the writes above (same helper, same SA-scope rule and
  // throw-on-forbidden convention). The history rows are read with the service
  // role (the read rules of this table name the admin tier): this gate is the
  // only gate on them, and the read stays narrowed to the one detachment.
  const { supabase } = await requireSlotEditAccess(detachmentId)
  await assertSectionView('master-lists')
  // Phone columns are closed to the session client (migration F2): select the non-phone columns here and merge the phones
  // from guard_slot_history_phones by id. A failed phone read keeps the list and marks it `phones_unavailable`.
  const res = await createAdminClient()
    .from('guard_slot_history')
    .select('id, slot_number, action, old_guard_name, new_guard_name, changed_at')
    .eq('detachment_id', detachmentId)
    .order('changed_at', { ascending: false })
    .order('id', { ascending: false })
    .limit(50)
  if (readFailed(res)) {
    console.error('[getSlotHistory] history read failed', { error: res.error })
    throw new Error('Could not load the history — try again.')
  }
  const lines = (res.data ?? []) as unknown as Omit<SlotHistoryRow, 'old_guard_phone' | 'new_guard_phone'>[]
  if (lines.length === 0) return []
  const loaded = await loadSlotHistoryPhones(supabase, lines.map((l) => l.id))
  return lines.map((l) => ({
    ...l,
    old_guard_phone: loaded.phones.get(l.id)?.old ?? null,
    new_guard_phone: loaded.phones.get(l.id)?.new ?? null,
    ...(loaded.failed ? { phones_unavailable: true } : {}),
  }))
}

/** The guards who filed a Start at this store in the last 14 days: each once, with the newest one, newest first (#625). */
export async function getRecentStarters(detachmentId: string): Promise<RecentStarter[]> {
  const { supabase } = await requireSlotEditAccess(detachmentId)
  await assertSectionView('master-lists')
  // Session client: row security applies. One store's 14 days is normally well under 200 rows, and newest first means the
  // limit could only ever drop the oldest Starts.
  const res = await supabase
    .from('guard_soundoffs')
    .select('guard_id, submitted_at')
    .eq('detachment_id', detachmentId)
    .eq('type', 'start')
    .is('deleted_at', null)
    .gte('submitted_at', new Date(Date.now() - RECENT_START_MS).toISOString())
    .order('submitted_at', { ascending: false })
    .order('id', { ascending: false })
    .limit(1000)
  if (readFailed(res)) {
    console.error('[getRecentStarters] sound-off read failed', { error: res.error })
    throw new Error('Could not load the recent guards — try again.')
  }
  const newest = new Map<string, string>()
  for (const row of (res.data ?? []) as { guard_id: string; submitted_at: string }[]) {
    if (!newest.has(row.guard_id)) newest.set(row.guard_id, row.submitted_at)
  }
  return Array.from(newest, ([guardId, lastStartAt]) => ({ guardId, lastStartAt }))
}
