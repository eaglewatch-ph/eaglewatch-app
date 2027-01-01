'use server'

import { retiredRefMessage } from '@/lib/storage/retired-ref-error'
import { revalidatePath } from 'next/cache'
import { createClient } from '@/lib/supabase/server'
import { requireSaOrAdmin } from '@/lib/auth'
import { requireSectionEdit } from '@/lib/admin-rbac/require'
import { getManpowerEditableDetachmentIds } from '@/lib/dtr-scope'
import { emitSaShiftChange } from '@/lib/shift-audit/notify'
import { dutyWindowError, isDutyWindowDbError, DUTY_WINDOW_MAX_MESSAGE } from './duty-utils'
import { TERRITORIES_PATHS } from '@/lib/sa-territories/clients'

const PATHS = [
  '/dashboard/admin/master-lists/stores',
  '/dashboard/reports/securityassistant/mcdonalds/manpower',
  '/dashboard/reports/securityassistant/planet-sports/manpower',
  '/dashboard/reports/securityassistant/mcdonalds/soundoff',
  '/dashboard/reports/securityassistant/planet-sports/soundoff',
  // Territories lists each store's hours and guards too: without these, Back from here shows the old ones.
  ...TERRITORIES_PATHS,
]

function revalidateAll(detachmentId: string) {
  PATHS.forEach((p) => revalidatePath(p))
  revalidatePath(`/dashboard/admin/clients/detachments/${detachmentId}`)
  revalidatePath(`/dashboard/admin/clients/detachments/${detachmentId}/posts`)
}

// ─── Direct save (admin or SA in scope) ────────────────────────────────────
// The detachment_shift_audit trigger captures the change with auth.uid().
// Admin path: direct UPDATE (admin-write RLS allows it).
// SA path: SECURITY DEFINER RPC scoped to the four duty-time columns +
// detachment_supervisors membership check (the table RLS is admin-only).
export async function saveDutyShift(
  detachmentId: string,
  shift: 'ds' | 'ns',
  start: string | null,
  end: string | null,
  // When this save is a deliberate drift resolution (the "Set duty window"
  // direction of the resolve popover / bulk modal), stamp drift_reconciled_at
  // too. Plain duty-time edits leave it unset — only reconciliations count.
  //
  // `revalidate` (default true) is the opt-out for a caller that router.refresh()es
  // itself: bulkResolveDrift loops this per item and its modal repaints once at
  // the end, so each item passes false. The popovers in DutyCells have no refresh
  // of their own and keep the default.
  opts?: { reconciled?: boolean; revalidate?: boolean }
): Promise<void> {
  const access = await requireSaOrAdmin()
  // Classification gate: 'master-lists' regardless of caller. This action has
  // five call sites across four sections, all mutating the same
  // detachments.duty_* columns — the key follows the DATA here, not the calling
  // page (design doc §2 decision 3; deliberate departure from the #890
  // single-caller ruling). Do not re-key per caller: the only way to preserve
  // per-caller keys is a client-supplied section key, which is forgeable.
  const gate = await requireSectionEdit('master-lists')
  if (!gate.ok) throw new Error(gate.error)
  // 12 h cap (owner rule 2026-12-04): the editors check first; this is the server's own check, ahead of any write.
  const windowErr = dutyWindowError(start, end)
  if (windowErr) throw new Error(windowErr)
  const supabase = await createClient()

  if (access.isAdmin) {
    const payload: Record<string, string | null> = shift === 'ds'
      ? { duty_ds_start: start, duty_ds_end: end }
      : { duty_ns_start: start, duty_ns_end: end }
    if (opts?.reconciled) {
      payload.drift_reconciled_at = new Date().toISOString()
      payload.drift_reconciled_by = access.userId
    }
    const { error } = await supabase.from('detachments').update(payload as never).eq('id', detachmentId)
    if (error) throw new Error(isDutyWindowDbError(error) ? DUTY_WINDOW_MAX_MESSAGE : error.message)
  } else {
    const allowed = await getManpowerEditableDetachmentIds(supabase, access.userId, false)
    if (!allowed || !allowed.includes(detachmentId)) {
      throw new Error('Forbidden: this detachment is not in your scope.')
    }
    // #3086: the RPC answers whether the window really changed, decided inside the one UPDATE (a no-op or the second of two
    // overlapping identical saves updates 0 rows and answers false), so there is no separate read to race. No notice then.
    // null/undefined = an older function body still returning void (deploy gap): notify as before.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data: changed, error } = await (supabase as any).rpc('sa_save_duty_shift', {
      p_detachment_id: detachmentId,
      p_shift: shift,
      p_start: start,
      p_end: end,
    })
    if (error) throw new Error(isDutyWindowDbError(error) ? DUTY_WINDOW_MAX_MESSAGE : error.message)
    // The write has committed. Awaited so serverless does not cut it off; never throws.
    if (changed !== false) await emitSaShiftChange({ detachmentId, changedBy: access.userId, shift, start, end })
  }
  // revalidate:false — the caller (bulkResolveDrift → BulkResolveDrift modal) router.refresh()es (one render per click).
  if (opts?.revalidate !== false) revalidateAll(detachmentId)
}

// ─── SA path: queue a change for admin approval ────────────────────────────
// Requires a proof_url (already uploaded browser-direct). Admin sees the row
// in the pending panel on the detachment admin page.
export async function requestShiftChange(input: {
  detachmentId: string
  shift: 'ds' | 'ns'
  start: string
  end: string
  proofUrl: string
}): Promise<void> {
  const { detachmentId, shift, start, end, proofUrl } = input
  if (!proofUrl) throw new Error('Proof photo is required.')
  if (!start || !end) throw new Error('Start and end times are required.')
  const windowErr = dutyWindowError(start, end)
  if (windowErr) throw new Error(windowErr)

  const access = await requireSaOrAdmin()
  const gate = await requireSectionEdit('master-lists')
  if (!gate.ok) throw new Error(gate.error)
  const supabase = await createClient()

  // Scope check (admin can call this too, but normally won't — UI hides it).
  if (!access.isAdmin) {
    const allowed = await getManpowerEditableDetachmentIds(supabase, access.userId, false)
    if (!allowed || !allowed.includes(detachmentId)) {
      throw new Error('Forbidden: this detachment is not in your scope.')
    }
  }

  // Snapshot the current values so the admin sees what's actually changing
  // even if another edit lands first.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: row } = await (supabase as any)
    .from('detachments')
    .select('duty_ds_start, duty_ds_end, duty_ns_start, duty_ns_end')
    .eq('id', detachmentId)
    .single()

  const oldStart = shift === 'ds' ? (row?.duty_ds_start ?? null) : (row?.duty_ns_start ?? null)
  const oldEnd   = shift === 'ds' ? (row?.duty_ds_end ?? null)   : (row?.duty_ns_end ?? null)

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { error } = await (supabase as any).from('detachment_shift_change_requests').insert({
    detachment_id:   detachmentId,
    shift,
    requested_start: start,
    requested_end:   end,
    old_start:       oldStart,
    old_end:         oldEnd,
    proof_url:       proofUrl,
    requested_by:    access.userId,
  })
  if (error) throw new Error(retiredRefMessage(error) ?? error.message)
  revalidateAll(detachmentId)
}

// ─── Admin: approve a pending request ──────────────────────────────────────
// Applies the requested times to detachments (firing the audit trigger) and
// marks the request approved. Wrapped in a single Postgres transaction would
// be ideal but PostgREST doesn't expose one — the worst case if the second
// step fails is a duplicate-apply on retry, which is harmless (the trigger
// early-returns when nothing changed).
// NOTE: this intentionally does NOT stamp drift_reconciled_at — approving an
// SA's requested time change is not a deliberate duty↔IDOF drift resolution.
export async function approveShiftChange(requestId: string): Promise<void> {
  const access = await requireSaOrAdmin()
  const gate = await requireSectionEdit('master-lists')
  if (!gate.ok) throw new Error(gate.error)
  if (!access.isAdmin) throw new Error('Admin only.')

  const supabase = await createClient()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: req, error: fetchErr } = await (supabase as any)
    .from('detachment_shift_change_requests')
    .select('id, detachment_id, shift, requested_start, requested_end, status')
    .eq('id', requestId)
    .single()
  if (fetchErr || !req) throw new Error(fetchErr?.message ?? 'Request not found.')
  if (req.status !== 'pending') throw new Error(`Request is already ${req.status}.`)

  const payload = req.shift === 'ds'
    ? { duty_ds_start: req.requested_start, duty_ds_end: req.requested_end }
    : { duty_ns_start: req.requested_start, duty_ns_end: req.requested_end }

  // A request filed before the 12 h cap may still be pending: refuse it here with the message, never a raw constraint error.
  const windowErr = dutyWindowError(req.requested_start, req.requested_end)
  if (windowErr) throw new Error(windowErr)

  const { error: upErr } = await supabase
    .from('detachments')
    .update(payload as never)
    .eq('id', req.detachment_id)
  if (upErr) throw new Error(isDutyWindowDbError(upErr) ? DUTY_WINDOW_MAX_MESSAGE : upErr.message)

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { error: stampErr } = await (supabase as any)
    .from('detachment_shift_change_requests')
    .update({
      status: 'approved',
      reviewed_by: access.userId,
      reviewed_at: new Date().toISOString(),
    })
    .eq('id', requestId)
  if (stampErr) throw new Error(stampErr.message)

  revalidateAll(req.detachment_id)
}

// ─── Admin: reject a pending request ───────────────────────────────────────
export async function rejectShiftChange(requestId: string, notes: string | null): Promise<void> {
  const access = await requireSaOrAdmin()
  const gate = await requireSectionEdit('master-lists')
  if (!gate.ok) throw new Error(gate.error)
  if (!access.isAdmin) throw new Error('Admin only.')

  const supabase = await createClient()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: req, error: fetchErr } = await (supabase as any)
    .from('detachment_shift_change_requests')
    .select('id, detachment_id, status')
    .eq('id', requestId)
    .single()
  if (fetchErr || !req) throw new Error(fetchErr?.message ?? 'Request not found.')
  if (req.status !== 'pending') throw new Error(`Request is already ${req.status}.`)

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { error } = await (supabase as any)
    .from('detachment_shift_change_requests')
    .update({
      status: 'rejected',
      reviewed_by: access.userId,
      reviewed_at: new Date().toISOString(),
      review_notes: notes,
    })
    .eq('id', requestId)
  if (error) throw new Error(error.message)

  revalidateAll(req.detachment_id)
}
