'use server'

// Write actions behind the store-shifts Data-quality "Fix" dialog
// (components/reports/dq-fix/FixDqDialog.tsx). Each re-gates on the server,
// refuses when the row changed since the page loaded, audits, and returns a
// STATELESS undo token (same pattern as backfill-window-actions.ts). None of
// them revalidatePath — the dialog router.refresh()es once (CLAUDE.md: an
// action's revalidate re-renders the whole current route in its response).
// The detachment_shift_audit DB trigger additionally records window changes.
//
// Layout: shared helpers first, then one export pair per fix (action + undo).
// Add new fixes below the last pair and reuse gateMasterLists().

import { dutyWindowError } from './duty-utils'
import { createClient } from '@/lib/supabase/server'
import { requireAdmin } from '@/lib/auth'
import { requireSectionEdit } from '@/lib/admin-rbac/require'
import { withRateLimit } from '@/lib/rate-limit/wrap'
import { logAuditEvent, AUDIT_ACTIONS } from '@/lib/audit-log'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import { formatTimestampDatePHT } from '@/lib/datetime/pht'
import { createAdminClient, hasAdminClient } from '@/lib/supabase/admin'
import { TERMINATION_COPY, isRealDate, validateTerminationDate } from '@/lib/detachments/termination'
import { setDetachmentStatus, undoDetachmentStatusBatch, undoSkipKinds } from '@/lib/detachments/status-change'
import { loadEmployeePii } from '@/lib/employees/pii-lookup'
import {
  collectSaRecipients, sendDqConfirmPost, sendDqConfirmPostDigest, DQ_NOTIFY_DEDUPE_DAYS,
  type DigestPairInput, type DigestPairOutcome, type DqNotifyResult, type SaEmployeeRow, type SaRecipient,
} from '@/lib/store-shifts/dq-notify-sa'
import {
  ASK_SA_CAP, ASK_SA_CONCURRENCY, ASK_SA_RESERVE_MS, ASK_SA_TIME_BUDGET_MS, askSaBuckets, dedupeAskSaTargets,
  eligibleAskSaTargets, runBoundedWithDeadline,
  type AskSaSkipReason, type AskSaSummary, type AskSaTarget,
} from '@/lib/store-shifts/ask-sa-eligibility'
import { loadShiftRollup } from '@/lib/store-shifts/load-shift-rollup'
import { loadDqFixContext } from '@/lib/store-shifts/load-dq-fix-context'
import { MCDO_CONFIG, PS_CONFIG } from '@/lib/store-shifts/clients'
import type { DqItem } from '@/lib/store-shifts/manpower-rollup'
import { loadSlotPhones, slotPhoneKey } from '@/lib/manpower/guard-phones'

export type DqActionResult =
  // `partial`: the write went through but part of it did not (slots not cleared / skipped) —
  // the UI shows a warning, never a green success.
  | { ok: true; message: string; partial?: true; undo?: { token: string; label: string } }
  | { ok: false; error: string }

type DqShift = 'day' | 'night'
const COLS: Record<DqShift, { start: 'duty_ds_start' | 'duty_ns_start'; end: 'duty_ds_end' | 'duty_ns_end' }> = {
  day: { start: 'duty_ds_start', end: 'duty_ds_end' },
  night: { start: 'duty_ns_start', end: 'duty_ns_end' },
}
const isShift = (v: unknown): v is DqShift => v === 'day' || v === 'night'
// The duty_* columns are `time`, so '' can never be stored (Postgres rejects it);
// the '' arm is defensive only. Because of that, `.is(col, null)` is an exact
// SQL-side "blank" test and is used to make the undo write itself no-clobber.
const blank = (v: unknown) => v == null || v === ''
// A stored/undo time: HH:MM or HH:MM:SS.
const TIME_TOKEN_RE = /^([01]\d|2[0-3]):[0-5]\d(:[0-5]\d)?$/
// HH:MM view of a stored 'HH:MM:SS' time (null and '' are the same "blank").
const hhmmOrNull = (v: string | null | undefined) => (blank(v) ? null : (v as string).slice(0, 5))

// Same pairing as backfill-window-actions.ts: admin tier, then the master-lists
// classification (the key follows the DATA — these write detachments.duty_*).
async function gateMasterLists(): Promise<string | null> {
  await requireAdmin()
  const gate = await requireSectionEdit('master-lists')
  return gate.ok ? null : gate.error
}

export const clearDutyWindow = withRateLimit(
  null,
  async (
    _user: { id: string },
    // `expected` is what the dialog was showing; when given, a window that no
    // longer matches it is refused (stale dialog). Callers that omit it are unguarded.
    input: { detId: string; shift: DqShift; expected?: { start: string | null; end: string | null } },
  ): Promise<DqActionResult> => {
    const denied = await gateMasterLists()
    if (denied) return { ok: false, error: denied }
    if (!input?.detId || !isShift(input.shift)) return { ok: false, error: 'Invalid request.' }
    const c = COLS[input.shift]
    const supabase = await createClient()
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    // pii-read: open-columns — the columns are the duty start and end pair of one shift
    const { data: row } = await (supabase as any).from('detachments')
      .select(`id, ${c.start}, ${c.end}`).eq('id', input.detId).maybeSingle()
    if (!row) return { ok: false, error: 'Store not found.' }
    const start = row[c.start] as string | null
    const end = row[c.end] as string | null
    if (input.expected && (hhmmOrNull(start) !== hhmmOrNull(input.expected.start) || hhmmOrNull(end) !== hhmmOrNull(input.expected.end))) {
      return { ok: false, error: 'The window was changed since — reload and try again.' }
    }
    if (blank(start) && blank(end)) return { ok: false, error: 'That window is already blank.' }
    // Compare-and-set on the values just read (per column: .eq when set, .is
    // null when blank), so a concurrent edit between the read and this write
    // yields 0 rows instead of silently deleting the newer window. .select('id')
    // makes a 0-row update (changed row, RLS, row vanished) visible instead of
    // reporting a success that changed nothing.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    // pii-read: open-columns — the columns are the duty start and end pair of one shift
    let upd = (supabase as any).from('detachments')
      .update({ [c.start]: null, [c.end]: null }).eq('id', input.detId)
    upd = start == null ? upd.is(c.start, null) : upd.eq(c.start, start)
    upd = end == null ? upd.is(c.end, null) : upd.eq(c.end, end)
    const { data: hit, error } = await upd.select('id')
    if (error) return { ok: false, error: 'Could not remove the window. Try again.' }
    if (!hit?.length) return { ok: false, error: 'The window was changed since — reload and try again.' }
    await logAuditEvent({
      action: AUDIT_ACTIONS.detachment.duty_window_clear,
      resourceType: 'detachment', resourceId: input.detId,
      metadata: { shift: input.shift, from: { start, end }, via: 'dq_fix' },
    })
    return {
      ok: true,
      message: `Removed the ${input.shift} window`,
      undo: { token: JSON.stringify({ detId: input.detId, shift: input.shift, start, end }), label: 'Undo' },
    }
  },
)

export const undoClearDutyWindow = withRateLimit(
  null,
  async (_user: { id: string }, input: { token: string }): Promise<DqActionResult> => {
    const denied = await gateMasterLists()
    if (denied) return { ok: false, error: denied }
    let t: { detId?: unknown; shift?: unknown; start?: unknown; end?: unknown }
    try { t = JSON.parse(input?.token ?? '') } catch { return { ok: false, error: 'Invalid undo token.' } }
    if (!t || typeof t !== 'object' || typeof t.detId !== 'string' || !isShift(t.shift) || (t.start != null && typeof t.start !== 'string') || (t.end != null && typeof t.end !== 'string')) {
      return { ok: false, error: 'Invalid undo token.' }
    }
    // The values are written straight back to `time` columns: only real times are allowed.
    if ((t.start != null && !TIME_TOKEN_RE.test(t.start)) || (t.end != null && !TIME_TOKEN_RE.test(t.end))) {
      return { ok: false, error: 'Invalid undo token.' }
    }
    // Restoring must not reinstate a window over the 12 h cap (owner rule 2026-12-04).
    const restoreErr = dutyWindowError(t.start, t.end)
    if (restoreErr) return { ok: false, error: restoreErr }
    // A clear only ever happens on a window with at least one time, so a token
    // with both null is forged/corrupt — and restoring it would be a no-op "success".
    if (t.start == null && t.end == null) return { ok: false, error: 'Invalid undo token.' }
    const c = COLS[t.shift]
    const supabase = await createClient()
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    // pii-read: open-columns — the columns are the duty start and end pair of one shift
    const { data: row } = await (supabase as any).from('detachments')
      .select(`id, ${c.start}, ${c.end}`).eq('id', t.detId).maybeSingle()
    if (!row) return { ok: false, error: 'Store not found.' }
    if (!blank(row[c.start]) || !blank(row[c.end])) return { ok: false, error: 'The window was changed since — undo skipped.' }
    // The write is itself conditional on both columns still being NULL, so a
    // re-set landing between the read above and this write cannot be clobbered
    // (0 rows hit → skipped, never a silent overwrite or a false success).
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    // pii-read: open-columns — the columns are the duty start and end pair of one shift
    const { data: hit, error } = await (supabase as any).from('detachments')
      .update({ [c.start]: t.start ?? null, [c.end]: t.end ?? null })
      .eq('id', t.detId).is(c.start, null).is(c.end, null).select('id')
    if (error) return { ok: false, error: 'Undo failed. Try again.' }
    if (!hit?.length) return { ok: false, error: 'The window was changed since — undo skipped.' }
    await logAuditEvent({
      action: AUDIT_ACTIONS.detachment.duty_window_clear_undo,
      resourceType: 'detachment', resourceId: t.detId,
      metadata: { shift: t.shift, restored: { start: t.start, end: t.end } },
    })
    return { ok: true, message: `Restored the ${t.shift} window` }
  },
)

// ---------------------------------------------------------------------------
// Terminate a store (status + end_date, optionally clearing its guard slots)
// ---------------------------------------------------------------------------

const ACTIVE = ['operational', 'single_post'] as const
type SlotSnapshot = { slot_number: number; guard_name: string | null; guard_phone: string | null; employee_id: string | null }

// Slot writes go through the live set_guard_slot RPC (migration 20261212100000, same call as saveSlot / clearSlot in
// master-lists/_shared/slot-actions.ts): per-slot advisory lock, compare-and-swap on the identity passed, and the
// guard_slot_history row written in the SAME transaction (so this file never inserts history itself).
type SlotWrite = 'saved' | 'cleared' | 'unchanged' | 'stale' | 'error'
async function setSlotCas(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  sb: any, detId: string, slot: number,
  target: { name: string | null; phone: string | null; employeeId: string | null },
  expected: { name: string | null; phone: string | null; employeeId: string | null },
): Promise<SlotWrite> {
  const { data, error } = await sb.rpc('set_guard_slot', {
    p_detachment_id: detId, p_slot: slot,
    p_name: target.name, p_phone: target.phone, p_employee_id: target.employeeId,
    p_check_current: true, p_cur_employee_id: expected.employeeId, p_cur_name: expected.name, p_cur_phone: expected.phone,
  })
  if (error) return 'error'
  return data === 'saved' || data === 'cleared' || data === 'unchanged' || data === 'stale' ? data : 'error'
}
const NO_GUARD = { name: null, phone: null, employeeId: null }

// The status change itself is a clients-section write (same key as
// updateDetachmentStatus on the Clients > Detachments page).
async function gateClients(): Promise<string | null> {
  await requireAdmin()
  const gate = await requireSectionEdit('clients')
  return gate.ok ? null : gate.error
}

export const terminateDetachmentFromDq = withRateLimit(
  null,
  async (_user: { id: string }, input: { detId: string; endDate: string; clearSlots: boolean; expectedStatus?: string }): Promise<DqActionResult> => {
    const denied = await gateClients()
    if (denied) return { ok: false, error: denied }
    if (input?.clearSlots) {
      // Slot rows are master-lists data (clearSlot's own key).
      const slotGate = await requireSectionEdit('master-lists')
      if (!slotGate.ok) return { ok: false, error: slotGate.error }
    }
    if (!input?.detId) return { ok: false, error: 'Invalid request.' }
    if (!isRealDate(input.endDate ?? '')) return { ok: false, error: TERMINATION_COPY.notReal }
    // Cheap, DB-free refusal first (future date); the start-date arm needs the row, so it runs after the read.
    const today = getRequestTodayPHT()
    const early = validateTerminationDate(input.endDate, { today })
    if (early) return { ok: false, error: early }

    const supabase = await createClient()
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const sb = supabase as any
    const { data: before } = await sb.from('detachments').select('id, status, end_date, start_date').eq('id', input.detId).maybeSingle()
    if (!before) return { ok: false, error: 'Store not found.' }
    if (before.status === 'terminated') return { ok: false, error: 'This store is already terminated.' }
    if (!ACTIVE.includes(before.status)) return { ok: false, error: 'This store is not active.' }
    // Stale dialog: the status it was opened on no longer matches (optional guard).
    if (input.expectedStatus != null && input.expectedStatus !== before.status) {
      return { ok: false, error: TERMINATION_COPY.stale }
    }

    // Friendly single-store copy before the RPC's own start-date check.
    const bad = validateTerminationDate(input.endDate, { today, startDate: before.start_date })
    if (bad) return { ok: false, error: bad }

    // The status RPC does the write (and records the batch the undo uses), guarded by the status we just read.
    const res = await setDetachmentStatus(sb, { ids: [input.detId], status: 'terminated', endDate: input.endDate, expectedStatus: before.status })
    if (!res.ok) return { ok: false, error: res.error }
    if (res.stale > 0 || res.changed === 0) return { ok: false, error: TERMINATION_COPY.stale }

    // The store is terminated from here on. A slot-clear failure is surfaced in
    // the message (never reported as cleared) and the undo token still goes out.
    let slots: SlotSnapshot[] = []
    let slotsFailed = false
    let slotsChanged = 0
    if (input.clearSlots) {
      // Each slot is cleared by ONE set_guard_slot call (lock + compare-and-swap + history in a transaction), expecting
      // the identity just read: a slot that changed since is left alone ('stale') and stays out of the undo snapshot.
      // The phone columns are closed to the session client (migration F2): the non-phone columns are read here and the
      // phones come from the gated RPC. An unreadable phone fails the whole clear (nothing is cleared against a guessed
      // phone); a slot with no phone row has none. The phones ride in the undo snapshot as its compare-and-swap expectation.
      const { data: rows, error: readErr } = await sb.from('branch_guard_slots')
        .select('slot_number, guard_name, employee_id').eq('detachment_id', input.detId)
        .order('slot_number', { ascending: true })
      const phoneLoad = readErr ? null : await loadSlotPhones(sb, [input.detId])
      if (readErr || !phoneLoad || phoneLoad.failed) {
        slotsFailed = true
      } else {
        const reported = new Set<number>() // slots already counted as stale or failed
        for (const row of (rows ?? []) as Omit<SlotSnapshot, 'guard_phone'>[]) {
          const s: SlotSnapshot = { ...row, guard_phone: phoneLoad.phones.get(slotPhoneKey(input.detId, row.slot_number)) ?? null }
          const status = await setSlotCas(sb, input.detId, s.slot_number, NO_GUARD,
            { name: s.guard_name, phone: s.guard_phone, employeeId: s.employee_id })
          if (status === 'cleared' || status === 'unchanged') slots.push(s)
          else if (status === 'stale') { slotsChanged++; reported.add(s.slot_number) }
          else { slotsFailed = true; reported.add(s.slot_number) }
        }
        // A guard saved into a slot that was empty at the read (no row then) was never visited: re-read and report any row
        // the loop did not clear, as changed meanwhile. It is neither cleared nor snapshotted, so undo stays exact.
        const { data: left, error: leftErr } = await sb.from('branch_guard_slots')
          .select('slot_number').eq('detachment_id', input.detId).order('slot_number', { ascending: true })
        if (leftErr) slotsFailed = true
        else slotsChanged += ((left ?? []) as { slot_number: number }[]).filter((r) => !reported.has(r.slot_number)).length
      }
    }

    await logAuditEvent({
      action: AUDIT_ACTIONS.detachment.dq_terminate,
      resourceType: 'detachment', resourceId: input.detId,
      metadata: {
        from: before.status, to: 'terminated', end_date: input.endDate, batch_id: res.batchId, slots_cleared: slots.length,
        ...(slotsFailed ? { slots_clear_failed: true } : {}), ...(slotsChanged ? { slots_changed: slotsChanged } : {}), via: 'dq_fix',
      },
    })
    return {
      ok: true,
      ...(slotsFailed || slotsChanged > 0 ? { partial: true as const } : {}),
      message: `Store terminated${slots.length ? ` · ${slots.length} slot${slots.length === 1 ? '' : 's'} cleared` : ''}${slotsChanged ? ` · ${slotsChanged} slot${slotsChanged === 1 ? '' : 's'} changed meanwhile, not cleared` : ''}${slotsFailed ? ' · slots could not be cleared' : ''}`,
      undo: {
        token: JSON.stringify({ detId: input.detId, batchId: res.batchId, slots }),
        label: 'Undo',
      },
    }
  },
)

export const undoTerminateDetachmentFromDq = withRateLimit(
  null,
  async (_user: { id: string }, input: { token: string }): Promise<DqActionResult> => {
    const denied = await gateClients()
    if (denied) return { ok: false, error: denied }
    let t: { detId?: unknown; batchId?: unknown; slots?: unknown }
    try { t = JSON.parse(input?.token ?? '') } catch { return { ok: false, error: 'Invalid undo token.' } }
    const slotsOk = !!t && typeof t === 'object' && Array.isArray(t.slots) && t.slots.every((s) =>
      s && typeof s === 'object' && Number.isInteger((s as SlotSnapshot).slot_number))
    if (!slotsOk || typeof t.detId !== 'string' || typeof t.batchId !== 'string') {
      return { ok: false, error: 'Invalid undo token.' }
    }
    const slots = t.slots as SlotSnapshot[]
    if (slots.length > 0) {
      const slotGate = await requireSectionEdit('master-lists')
      if (!slotGate.ok) return { ok: false, error: slotGate.error }
    }
    const supabase = await createClient()
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const sb = supabase as any
    // The RPC puts the store back only if it is still exactly as that terminate left it. Slots are restored
    // ONLY when this store itself came back — never into a store that is still terminated / was changed since.
    const res = await undoDetachmentStatusBatch(sb, t.batchId)
    if (!res.ok) return { ok: false, error: res.error }
    const mine = res.rows.find((r) => r.detachmentId === t.detId)
    if (!mine?.restored) {
      // Word the skip from the RPC's reason CODE: "changed" stays the default, but a row this caller can no
      // longer see (RLS) was not "changed" — say so.
      const kinds = undoSkipKinds(mine ? [mine] : undefined)
      if (kinds.has('hidden')) return { ok: false, error: 'The store is no longer visible to you — undo skipped.' }
      if (kinds.has('first-date') || kinds.has('other')) return { ok: false, error: 'The store could not be restored — undo skipped.' }
      return { ok: false, error: 'The store was changed since — undo skipped.' }
    }

    let restored = 0
    let skipped = 0
    for (const s of slots) {
      // A save expecting an EMPTY slot: one that was taken meanwhile answers 'stale' and is never overwritten. A snapshot
      // slot holding nothing at all answers 'unchanged' (there is nothing to put back): it counts as restored.
      const status = await setSlotCas(sb, t.detId, s.slot_number,
        { name: s.guard_name, phone: s.guard_phone, employeeId: s.employee_id }, NO_GUARD)
      if (status === 'saved' || status === 'unchanged') restored++
      else skipped++
    }
    await logAuditEvent({
      action: AUDIT_ACTIONS.detachment.dq_terminate_undo,
      resourceType: 'detachment', resourceId: t.detId,
      metadata: { from: 'terminated', batch_id: t.batchId, slots_restored: restored, slots_skipped: skipped },
    })
    return {
      ok: true,
      ...(skipped > 0 ? { partial: true as const } : {}),
      message: `Store restored${restored ? ` · ${restored} slot${restored === 1 ? '' : 's'} back` : ''}${skipped ? ` · ${skipped} slot${skipped === 1 ? '' : 's'} skipped (taken or failed)` : ''}`,
    }
  },
)

// ---------------------------------------------------------------------------
// Ask the store's SA (in-app) with the pre-written "confirm this post" note
// ---------------------------------------------------------------------------

const SA_COPY_HINT = 'use "Copy note for SA" and send it to them by text'
const joinNames = (names: string[]) => names.join('; ')
const SEND_FAILED = 'Could not send the notification. Try again.'

/** A store's name and the logins of its Security Assistants, or why that could not be read. */
type StoreSaLookup =
  | { kind: 'ok'; store: string; recipients: SaRecipient[]; saCount: number; withoutLogin: string[] }
  | { kind: 'fail'; store: string; error: string }

/**
 * THE one recipient resolver behind the single button AND the bulk action: the store name from `detachments`, then the
 * store's Security Assistants (the canonical SA assignment, as in lib/auth.ts: a supervisor-only store has no SA, and
 * messaging its supervisor would burn the 7-day claim instead of returning no_sa) and their logins. Reads only, so it
 * is safe to abandon at a deadline. Uses the signed-in admin's session client.
 */
async function lookupStoreSas(detId: string): Promise<StoreSaLookup> {
  const supabase = await createClient()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const sb = supabase as any
  const { data: det, error: detErr } = await sb.from('detachments').select('id, name').eq('id', detId).maybeSingle()
  if (detErr) return { kind: 'fail', store: '', error: 'Could not look up the store. Try again.' }
  if (!det) return { kind: 'fail', store: '', error: 'Store not found.' }
  const store = String(det.name ?? '')

  const { data: sups, error: supErr } = await sb.from('detachment_supervisors').select('employee_id')
    .eq('detachment_id', detId).eq('position', 'Security Assistant')
  if (supErr) return { kind: 'fail', store, error: 'Could not look up the store\'s SA. Try again.' }
  const empIds = [...new Set(((sups ?? []) as { employee_id: string | null }[]).map((r) => r.employee_id).filter((x): x is string => !!x))]
  // user_id / linked_user_ids / full_name / status are open to the session role (not PII-tier columns).
  const { data: emps, error: empErr } = empIds.length
    ? await sb.from('employees').select('id, full_name, user_id, linked_user_ids, status').in('id', empIds)
    : { data: [], error: null }
  if (empErr) return { kind: 'fail', store, error: 'Could not look up the store\'s SA. Try again.' }
  const { recipients, saCount, withoutLogin } = collectSaRecipients((emps ?? []) as SaEmployeeRow[])
  return { kind: 'ok', store, recipients, saCount, withoutLogin }
}

/** The result for a lookup that leaves nobody to message (failed / no SA / no login), or null when there are logins. */
function noRecipientsResult(lookup: StoreSaLookup): Extract<NotifyOneResult, { kind: 'fail' | 'skipped' }> | null {
  if (lookup.kind === 'fail') return lookup
  if (lookup.saCount === 0) return { kind: 'skipped', store: lookup.store, reason: 'no_sa' }
  if (lookup.recipients.length === 0) return { kind: 'skipped', store: lookup.store, reason: 'no_login', withoutLogin: lookup.withoutLogin }
  return null
}

type NotifyOneResult =
  | { kind: 'sent'; store: string; res: DqNotifyResult; withoutLogin: string[] }
  | {
      kind: 'skipped'; store: string
      reason: 'already_sent' | 'no_sa' | 'no_login' | 'opted_out' | 'disabled'
      sentAt?: string; names?: string[]; withoutLogin?: string[]
    }
  /** Nothing was sent and the cause is a failure (lookup / send), never "someone said no". */
  | { kind: 'fail'; store: string; error: string }

/**
 * The sender behind the single "Ask SA" button. The bulk action resolves recipients through the SAME
 * lookupStoreSas and registry / opt-out rules but sends ONE digest per SA (sendDqConfirmPostDigest), so a store's
 * recipients and skip reasons cannot drift between the two.
 * Everything is re-derived here — the store name from `detachments`, the message from
 * buildSaNote(), the recipients from detachment_supervisors → employees — so a client can only
 * say WHICH store and shift. The sender is the authenticated user (`user.id` becomes the RPC's
 * `p_by`): no input can choose it. Dedupe is the database claim inside
 * send_dq_confirm_post (lib/store-shifts/dq-notify-sa.ts); this function never inserts into
 * `notifications`. NOT exported: it assumes the caller already passed gateMasterLists() and
 * hasAdminClient().
 */
async function notifyOne(user: { id: string }, input: AskSaTarget): Promise<NotifyOneResult> {
  const lookup = await lookupStoreSas(input.detId)
  const early = noRecipientsResult(lookup)
  if (early) return early
  const { store, recipients, withoutLogin } = lookup as Extract<StoreSaLookup, { kind: 'ok' }>

  let res: DqNotifyResult
  try {
    res = await sendDqConfirmPost(createAdminClient(), {
      detId: input.detId, store, shift: input.shift, sentBy: user.id, today: getRequestTodayPHT(), recipients,
      // Addresses are in the closed PII tier — read only when the email channel is actually open.
      loadEmails: async (ids) => {
        const m = await loadEmployeePii(ids, ['email'], 'gateMasterLists() in dq-fix-actions.ts (requireAdmin + master-lists edit)')
        return Object.fromEntries(ids.map((id) => [id, m.get(id)?.email ?? null]))
      },
    })
  } catch (e) {
    console.error('[dq-fix] notify SA failed', { detachmentId: input.detId, error: e })
    return { kind: 'fail', store, error: SEND_FAILED }
  }

  switch (res.skipped) {
    case 'registry_disabled': return { kind: 'skipped', store, reason: 'disabled' }
    case 'already_sent': return { kind: 'skipped', store, reason: 'already_sent', sentAt: res.sentAt }
    case 'opted_out': return { kind: 'skipped', store, reason: 'opted_out', names: [...new Set(recipients.map((r) => r.name))] }
    case 'failed': return { kind: 'fail', store, error: SEND_FAILED }
    default: break
  }

  await logAuditEvent({
    action: AUDIT_ACTIONS.detachment.dq_notify_sa,
    resourceType: 'detachment', resourceId: input.detId,
    metadata: {
      shift: input.shift, store, notified: res.notified, emailed: res.emailed, failed: res.failed,
      employee_ids: [...new Set(recipients.map((r) => r.employeeId))], via: 'dq_fix',
    },
  })
  return { kind: 'sent', store, res, withoutLogin }
}

/** The dialog's "Notify SA" button (one store, one shift). */
export const notifySaAboutDq = withRateLimit(
  'dq_notify_sa',
  async (user: { id: string }, input: { detId: string; shift: DqShift }): Promise<DqActionResult> => {
    const denied = await gateMasterLists()
    if (denied) return { ok: false, error: denied }
    if (!input || typeof input.detId !== 'string' || !input.detId || !isShift(input.shift)) return { ok: false, error: 'Invalid request.' }
    // user_notification_preferences is own-row-only under RLS and the send RPC is service_role only:
    // without the service-role client, refuse rather than send blind (opt-outs ignored).
    if (!hasAdminClient()) return { ok: false, error: 'Notifications are not available right now. Try again later.' }

    const r = await notifyOne(user, { detId: input.detId, shift: input.shift })
    if (r.kind === 'fail') return { ok: false, error: r.error }
    if (r.kind === 'skipped') {
      const { store } = r
      switch (r.reason) {
        case 'no_sa': return { ok: false, error: `${store} has no Security Assistant assigned — ${SA_COPY_HINT}.` }
        case 'no_login': {
          const w = r.withoutLogin ?? []
          return { ok: false, error: `${joinNames(w)} ${w.length === 1 ? 'has' : 'have'} no app login — ${SA_COPY_HINT}.` }
        }
        case 'disabled': return { ok: false, error: 'This notification is switched off in Notification Settings.' }
        case 'already_sent':
          return { ok: false, error: `The SA was already notified about the ${input.shift} shift at ${store} on ${formatTimestampDatePHT(r.sentAt ?? '', { month: 'short' })} — one notification per store and shift every ${DQ_NOTIFY_DEDUPE_DAYS} days.` }
        case 'opted_out':
          return { ok: false, error: `${joinNames(r.names ?? [])} turned this notification off in their settings — ${SA_COPY_HINT}.` }
      }
    }
    const { res, withoutLogin } = r
    const who = res.notifiedNames.length ? joinNames(res.notifiedNames) : 'the SA'
    const missed = [
      ...(withoutLogin.length ? [`${joinNames(withoutLogin)} ${withoutLogin.length === 1 ? 'has' : 'have'} no app login`] : []),
      ...(res.failed > 0 ? [`${res.failed} login${res.failed === 1 ? '' : 's'} could not be reached`] : []),
    ]
    return {
      ok: true,
      ...(missed.length ? { partial: true as const } : {}),
      message: `Sent to ${who}${missed.length ? ` · ${missed.join(' · ')}` : ''}`,
    }
  },
)

const SKIP_OF: Record<Extract<NotifyOneResult, { kind: 'skipped' }>['reason'], AskSaSkipReason> = {
  already_sent: 'already_sent', no_sa: 'no_sa', no_login: 'no_login', opted_out: 'opted_out', disabled: 'disabled',
}

export type AskSaBulkResult =
  | ({ ok: true } & AskSaSummary)
  | { ok: false; error: string }

/**
 * Bulk "Ask SAs" for stores whose duty window is blank AND that have no sound-off evidence
 * (spec §6). The client names (store, shift) pairs; this action decides which may be messaged:
 *  1. gate (admin + master-lists edit), then the 100-target cap, BEFORE any lookup or send
 *     (and the whole call is rate-limited under dq_notify_sa_bulk, ahead of everything);
 *  2. eligibility is re-derived on the server — the client's whole-client rollup is re-run,
 *     intersected with its idof_no_window items, and only blank-window shifts with ZERO
 *     sound-off starts in the evidence window pass — so a stale or tampered client cannot
 *     message SAs about a store that has evidence;
 *  3. the SA logins of every eligible store are resolved by the SAME lookupStoreSas as the single button,
 *     ASK_SA_CONCURRENCY at a time, then ONE send_dq_confirm_post_digest call claims every askable pair and
 *     delivers ONE card per SA login listing all of that login's stores (one email per SA too). A wall-clock
 *     budget (ASK_SA_TIME_BUDGET_MS from the start of this action; the page's maxDuration is 60 s) minus
 *     ASK_SA_RESERVE_MS (kept for the RPC, emails and the summary) bounds the lookups: a store not resolved in
 *     time — never started, or still running at the cut-off — has its pairs reported `not_started`, never
 *     claimed, so the admin still gets a summary and can press again (the claim makes a re-run idempotent).
 * The result counts DISTINCT stores (a store with a day and a night target counts once) — see
 * askSaBuckets. Nothing here revalidates; the caller router.refresh()es once.
 */
export const notifySaAboutDqBulk = withRateLimit(
  'dq_notify_sa_bulk',
  async (user: { id: string }, input: { client: 'ps' | 'mcdo'; targets: AskSaTarget[] }): Promise<AskSaBulkResult> => {
    const denied = await gateMasterLists()
    if (denied) return { ok: false, error: denied }
    if (!input || (input.client !== 'ps' && input.client !== 'mcdo') || !Array.isArray(input.targets)) return { ok: false, error: 'Invalid request.' }
    const targets = dedupeAskSaTargets(
      input.targets.filter((t): t is AskSaTarget => !!t && typeof t.detId === 'string' && t.detId.length > 0 && isShift(t.shift)),
    )
    if (targets.length === 0) return { ok: false, error: 'No stores selected.' }
    if (targets.length > ASK_SA_CAP) {
      return { ok: false, error: `Too many stores at once (${targets.length}). Ask at most ${ASK_SA_CAP} at a time.` }
    }
    if (!hasAdminClient()) return { ok: false, error: 'Notifications are not available right now. Try again later.' }

    // Wall-clock, NOT getRequestNow(): that is React cache()d (one frozen instant per request), so a budget measured
    // with it could never expire. `today` below stays on the request instant (a calendar day, not a duration).
    const startedAt = Date.now()
    const config = input.client === 'ps' ? PS_CONFIG : MCDO_CONFIG
    const today = getRequestTodayPHT()
    let items: DqItem[]
    let storeName: Map<string, string>
    let backfill: Awaited<ReturnType<typeof loadDqFixContext>>['backfill']
    try {
      const supabase = await createClient()
      const roll = await loadShiftRollup(supabase, config)
      const wanted = new Set(targets.map((t) => `${t.detId}:${t.shift}`))
      items = roll.dq.filter((i) => i.kind === 'idof_no_window' && wanted.has(`${i.detId}:${i.shift}`))
      storeName = new Map([...items.map((i) => [i.detId, i.store] as const), ...roll.perStore.map((s) => [s.id, s.name] as const)])
      backfill = (await loadDqFixContext(supabase, config, items, today)).backfill
    } catch (e) {
      console.error('[dq-fix] ask SAs eligibility load failed', { error: e })
      return { ok: false, error: 'Could not check which stores can be asked. Try again.' }
    }
    const { eligible, notEligible } = eligibleAskSaTargets(targets, items, backfill)
    const nameOf = (detId: string, fromRes?: string) => fromRes || storeName.get(detId) || 'Unknown store'

    const outcomes: { detId: string; store: string; shift: DqShift; reason: AskSaSkipReason | null }[] = notEligible.map((t) => ({
      detId: t.detId, store: nameOf(t.detId), shift: t.shift, reason: 'not_eligible' as const,
    }))
    // 1. Resolve the SA logins of every DISTINCT store (a store asked for day AND night is looked up once), bounded by the
    //    resolution deadline = the action budget minus the tail reserved for the RPC, emails and reporting. Each lookup also
    //    races that deadline (runBoundedWithDeadline): one still running at the cut-off is abandoned, its store comes back
    //    unresolved and its pairs are `not_started` — never claimed, and a late result is ignored.
    const storeIds = [...new Set(eligible.map((t) => t.detId))]
    const looked = await runBoundedWithDeadline(storeIds, async (detId): Promise<StoreSaLookup> => {
      try {
        return await lookupStoreSas(detId)
      } catch (e) {
        console.error('[dq-fix] ask SAs lookup failed', { detachmentId: detId, error: e })
        return { kind: 'fail', store: '', error: SEND_FAILED }
      }
    }, { concurrency: ASK_SA_CONCURRENCY, now: Date.now, deadlineAt: startedAt + ASK_SA_TIME_BUDGET_MS - ASK_SA_RESERVE_MS })
    const lookupOf = new Map<string, StoreSaLookup>()
    storeIds.forEach((detId, i) => { const r = looked[i]; if (r.started) lookupOf.set(detId, r.value) })

    // 2. Pairs with at least one login go to ONE digest call; the rest take their skip reason straight from the lookup.
    const toSend: DigestPairInput[] = []
    for (const t of eligible) {
      const lk = lookupOf.get(t.detId)
      if (lk && lk.kind === 'ok' && !noRecipientsResult(lk)) toSend.push({ detId: t.detId, store: lk.store, shift: t.shift, recipients: lk.recipients })
    }
    const digestOf = new Map<string, DigestPairOutcome>()
    if (toSend.length > 0) {
      try {
        const out = await sendDqConfirmPostDigest(createAdminClient(), {
          pairs: toSend, sentBy: user.id, today, emailDeadlineAt: startedAt + ASK_SA_TIME_BUDGET_MS,
          // Addresses are in the closed PII tier — read only when the email channel is actually open.
          loadEmails: async (ids) => {
            const m = await loadEmployeePii(ids, ['email'], 'gateMasterLists() in dq-fix-actions.ts (requireAdmin + master-lists edit)')
            return Object.fromEntries(ids.map((id) => [id, m.get(id)?.email ?? null]))
          },
        })
        for (const o of out.pairs) digestOf.set(`${o.detId}:${o.shift}`, o)
      } catch (e) {
        // Unknown outcome of the whole send: report an error for each pair (the claim makes pressing again safe).
        console.error('[dq-fix] ask SAs digest failed', { error: e })
      }
    }

    // 3. Summary order follows the request order. A pair the digest did not report (a thrown send) is an error.
    const audits: Promise<void>[] = []
    for (const t of eligible) {
      const lk = lookupOf.get(t.detId)
      if (!lk) { outcomes.push({ detId: t.detId, store: nameOf(t.detId), shift: t.shift, reason: 'not_started' }); continue }
      const store = nameOf(t.detId, lk.store)
      const early = noRecipientsResult(lk)
      if (early) {
        outcomes.push({ detId: t.detId, store, shift: t.shift, reason: early.kind === 'skipped' ? SKIP_OF[early.reason] : 'error' })
        continue
      }
      const o = digestOf.get(`${t.detId}:${t.shift}`)
      if (!o) { outcomes.push({ detId: t.detId, store, shift: t.shift, reason: 'error' }); continue }
      if (o.status === 'sent') {
        outcomes.push({ detId: t.detId, store, shift: t.shift, reason: null })
        const recipients = (lk as Extract<StoreSaLookup, { kind: 'ok' }>).recipients
        audits.push(logAuditEvent({
          action: AUDIT_ACTIONS.detachment.dq_notify_sa,
          resourceType: 'detachment', resourceId: t.detId,
          metadata: {
            shift: t.shift, store, notified: o.notified, emailed: o.emailed, failed: 0,
            employee_ids: [...new Set(recipients.map((r) => r.employeeId))], via: 'dq_bulk',
          },
        }))
        continue
      }
      const reason: AskSaSkipReason = o.skipped === 'already_sent' ? 'already_sent' : o.skipped === 'opted_out' ? 'opted_out'
        : o.skipped === 'registry_disabled' ? 'disabled' : o.skipped === 'no_recipient' ? 'no_login' : 'error'
      outcomes.push({ detId: t.detId, store, shift: t.shift, reason })
    }
    await Promise.all(audits)
    return { ok: true, ...askSaBuckets(outcomes) }
  },
)
