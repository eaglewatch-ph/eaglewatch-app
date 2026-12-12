'use server'

import { retiredRefMessage } from '@/lib/storage/retired-ref-error'
import { redirect, RedirectType } from 'next/navigation'
import { revalidatePath } from 'next/cache'
import { after } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { requireAdmin } from '@/lib/auth'
import { requireSectionEdit, requireAdminSectionEdit } from '@/lib/admin-rbac/require'
import { sanitizeNextPath, withQueryParam } from '@/lib/safe-redirect'
import { logAuditEvent, AUDIT_ACTIONS } from '@/lib/audit-log'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import {
  snapshotStandards,
  notifyAfterIDOFWrite,
} from '@/lib/allowance/tier-crossing-orchestrator'
import { IDOF_INFORMED_BY_EMBED, informedByName } from '@/lib/idof/informed-by'
import { ACK_BY_NAME_TOO_LONG, ackByNameTooLong, cleanAckByName } from '@/lib/idof/confirmed-by-name'
import { notifyAccountingAfterIdofWrite, idofCountsChanged } from '@/lib/idof/accounting-notify'
import type { IdofEntryLike } from '@/lib/idof/history-row'
import { parseIdofForm, parseAutoCloseAnswer } from './parse-idof-form'
import { validateIdof, applySyntheticEndDate } from './validate-idof'
import { UUID_RE } from '@/lib/uuid'

// Fixed text for a failed IDOF write: the raw DB message can carry constraint
// names and column data, so it is logged (allowlisted ids + the Error), never returned.
const IDOF_SAVE_FAILED = "Couldn't save this IDOF. Please try again."
type IdofSaveResult = { error?: string; field?: string; ask?: boolean }

// The write goes through the service-role RPC save_idof_entry (migration 20261122100000): it takes the detachment-row lock first, decides
// on FRESH state whether the "close this store automatically?" answer is required, and stamps who answered. Callers have already passed
// requireAdmin() + requireAdminSectionEdit('clients') (ACTIVE admin, clients classification can edit) and every pre-check below; the RPC is
// unreachable by session roles. The old session-client writes were also stopped by is_active_user() in RLS; the service role bypasses that, so
// the active-admin check lives in the gate (requireSectionEdit alone lets an inactive profile through as a non-admin).
const ANSWER_REQUIRED = 'Another change just made this the last line. Choose whether to close the store automatically.'
const IDOF_STALE = 'This line was changed by someone else while you were editing. Reload the page and try again.'
type RpcSaved = { id: string; storeStatus: string | null; storeEndDate: string | null }

async function saveIdofViaRpc(args: {
  op: 'insert' | 'update'
  detachmentId: string
  idofId: string | null
  /** The verified acting admin (the gate's access.userId): stamped as auto_close_answered_by / accounting_informed_by by the RPC. */
  actorId: string | null | undefined
  payload: Record<string, unknown>
  answer: 'yes' | 'no' | null
  expectSynthetic: boolean | null
}): Promise<RpcSaved | IdofSaveResult> {
  // A NULL actor would commit the save with no 'answered by' / 'sent to Accounting by' stamp: refuse instead of writing blank.
  if (!args.actorId) return { error: 'Not signed in' }
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  const { detachment_id: _omit, ...row } = args.payload
  void _omit
  // authz-ok: requireAdmin() + requireAdminSectionEdit('clients') ran in the calling action; this RPC is service_role-only.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data, error } = await (createAdminClient() as any).rpc('save_idof_entry', {
    p_op: args.op, p_detachment_id: args.detachmentId, p_id: args.idofId, p_row: row,
    p_answer: args.answer, p_actor: args.actorId, p_expect_synthetic: args.expectSynthetic,
  })
  if (error) {
    console.error('[idof-save] rpc failed', { detachmentId: args.detachmentId, op: args.op, code: error.code, error })
    return { error: retiredRefMessage(error) ?? IDOF_SAVE_FAILED }
  }
  const r = (Array.isArray(data) ? data[0] : null) as { outcome?: string; id?: string; store_status?: string | null; store_end_date?: string | null } | null
  switch (r?.outcome) {
    case 'saved':
      return { id: r.id as string, storeStatus: r.store_status ?? null, storeEndDate: r.store_end_date ?? null }
    case 'answer_required':
      return { error: ANSWER_REQUIRED, field: 'auto_close_when_ended', ask: true }
    case 'report_owned':
      return { error: 'This entry is owned by an approved augmentation report. Edit it from the report queue instead.' }
    case 'stale':
      return { error: IDOF_STALE }
    case 'not_found':
      return { error: 'This IDOF line no longer exists. Go back to the store and check its lines.' }
    default:
      console.error('[idof-save] rpc returned no outcome', { detachmentId: args.detachmentId, op: args.op })
      return { error: IDOF_SAVE_FAILED }
  }
}

/** The store closed itself (auto-close) before this save landed: the line is saved, and the admin is told once on the next page. */
function withClosedStoreNotice(url: string, saved: RpcSaved): string {
  return saved.storeStatus === 'terminated' && saved.storeEndDate ? withQueryParam(url, 'idofStoreClosed', saved.storeEndDate) : url
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function fetchDetachmentName(supabase: any, detachmentId: string): Promise<string | null> {
  const { data } = await supabase
    .from('detachments').select('name').eq('id', detachmentId).maybeSingle()
  return (data?.name as string | undefined) ?? null
}

// Read the "keep these" array from the form (used by edit-mode to drop
// previously-uploaded photos via the thumbnail × button). Form sends one
// hidden input per kept URL: name="photo_urls_keep" value="<url>".
function readKeptPhotoUrls(fd: FormData): string[] {
  return (fd.getAll('photo_urls_keep') as string[]).filter((s) => typeof s === 'string' && s.length > 0)
}

// Post-write side effects for a headcount-affecting IDOF mutation: the
// tier-crossing re-computation (a SECOND full allowance pass — 6 more queries)
// and, on create/update, the accounting notice, which is a real Resend send
// plus its send-log row and two stamp updates. None of it changes what the user
// sees on the page they land on, but awaiting it put ~10 sequential round trips
// and an external API call inside every save — the write itself lands in well
// under a second. after() runs the block once the response has flushed
// (reliable on Vercel; a bare dangling promise can be dropped), so the Save
// button releases as soon as the ledger row is written.
//
// The `before` snapshot deliberately stays in the critical path — it has to be
// read before the mutation to be a "before".
//
// Both helpers already swallow their own errors; the catch here is belt-and-
// braces so nothing can surface as an unhandled rejection in the background task.
function afterIdofWrite(fn: () => Promise<void>): void {
  after(async () => {
    try { await fn() } catch (e) { console.error('[idof after-write] failed:', e) }
  })
}

// The guarded form (useUnsavedChangesGuard) sends history=replace when its guard history entry is on top: the
// redirect then replaces that entry instead of leaving [.., form, guard, dest] (Back would show the form twice).
// Only the exact literal counts; anything else keeps the default push. Not used by duplicateIdof, which is
// not submitted from the guarded form.
function redirectAfterSave(url: string, formData: FormData): never {
  if (formData.get('history') === 'replace') redirect(url, RedirectType.replace)
  redirect(url)
}

export async function createIdof(
  detachmentId: string,
  _prev: IdofSaveResult,
  formData: FormData
): Promise<IdofSaveResult> {
  await requireAdmin()
  // Role gate + the clients classification axis: a read-only-clients admin
  // passes requireAdmin() but must not mutate. requireAdminSectionEdit also refuses an inactive admin: the save below runs as service_role.
  const gate = await requireAdminSectionEdit('clients', 'edit IDOF lines')
  if (!gate.ok) return { error: gate.error }
  const supabase = await createClient()

  let newPhotoUrls: string[] = []
  try { newPhotoUrls = JSON.parse((formData.get('photo_urls') as string) || '[]').filter(Boolean) } catch { newPhotoUrls = [] }

  const photoUrls = [...readKeptPhotoUrls(formData), ...newPhotoUrls]
  const parsed = parseIdofForm(formData, detachmentId, getRequestTodayPHT())
  // Validate the RAW start_date: parseIdofForm falls a blank one back to today.
  const invalid = validateIdof(
    { ...parsed, start_date: formData.get('start_date') as string | null },
    { mode: 'create' },
  )
  if (invalid) return invalid
  const payload = { ...parsed, photo_urls: photoUrls }

  const before = await snapshotStandards(supabase, detachmentId)
  const saved = await saveIdofViaRpc({ op: 'insert', detachmentId, idofId: null, actorId: gate.access.userId, payload, answer: parseAutoCloseAnswer(formData), expectSynthetic: null })
  if (!('id' in saved)) return saved

  const newIdofId = saved.id
  afterIdofWrite(async () => {
    const detachmentName = await fetchDetachmentName(supabase, detachmentId)
    await notifyAfterIDOFWrite(supabase, detachmentId, before, { op: 'create', detachmentName })
    await notifyAccountingAfterIdofWrite(supabase, {
      idofId: newIdofId,
      detachmentId, detachmentName: detachmentName ?? 'this detachment', op: 'create',
    })
  })

  // Re-validated here (never trusted from the form body — a hidden field is
  // client-supplied like any other) — this is the enforcing check, not a
  // second opinion. Falls back to the detachment's own page, same as before
  // `next` existed.
  const nextPath = sanitizeNextPath(formData.get('next') as string | null)
  // "Save and add another" (the form's second submit button sends intent=add_another):
  // back to a fresh create form that carries only this entry's paperwork (new/page.tsx
  // reads fromIdof). Any other / absent intent is the plain Save.
  let dest = nextPath ?? `/dashboard/admin/clients/detachments/${detachmentId}`
  if (formData.get('intent') === 'add_another') {
    dest = withQueryParam(`/dashboard/admin/clients/detachments/${detachmentId}/idofs/new`, 'fromIdof', newIdofId)
    if (nextPath) dest = withQueryParam(dest, 'next', nextPath)
  }
  redirectAfterSave(withClosedStoreNotice(withQueryParam(dest, 'idofSaved', detachmentId), saved), formData)
}

export async function updateIdof(
  detachmentId: string,
  idofId: string,
  _prev: IdofSaveResult,
  formData: FormData
): Promise<IdofSaveResult> {
  await requireAdmin()
  const gate = await requireAdminSectionEdit('clients', 'edit IDOF lines')
  if (!gate.ok) return { error: gate.error }
  const supabase = await createClient()

  let newPhotoUrls: string[] = []
  try { newPhotoUrls = JSON.parse((formData.get('photo_urls') as string) || '[]').filter(Boolean) } catch { newPhotoUrls = [] }

  // Final photo set = the kept-from-existing list + the freshly uploaded.
  const photoUrls = [...readKeptPhotoUrls(formData), ...newPhotoUrls]
  const parsed = parseIdofForm(formData, detachmentId, getRequestTodayPHT())
  const basePayload = { ...parsed, photo_urls: photoUrls }

  // Read the pre-update row for the count-change + import-source gate.
  const { data: beforeRow } = await supabase
    .from('idof_entries').select('*').eq('id', idofId).single()
  // Defense-in-depth: the report is the SOLE writer of a row it owns
  // (augmentation_report_id != null). The UI hides the Edit control for
  // these rows, but that alone doesn't stop a direct request — reject here
  // too so there's never a second writer of one ledger row.
  if ((beforeRow as { augmentation_report_id?: string | null } | null)?.augmentation_report_id) {
    return { error: 'This entry is owned by an approved augmentation report. Edit it from the report queue instead.' }
  }
  // Validated after the report-owned guard so that denial keeps its own text; the
  // raw start_date again (blank falls back to today in the parser).
  const invalid = validateIdof(
    { ...parsed, start_date: formData.get('start_date') as string | null },
    { mode: 'update', original: beforeRow as { end_date?: string | null; synthetic_end_date?: boolean; post_type?: string | null } | null },
  )
  if (invalid) return invalid
  // Imported rows keep their synthesized end date unless a real one is typed.
  const payload = applySyntheticEndDate(basePayload, beforeRow as { synthetic_end_date?: boolean | null } | null)
  const before = await snapshotStandards(supabase, detachmentId)
  const saved = await saveIdofViaRpc({
    op: 'update', detachmentId, idofId, actorId: gate.access.userId, payload, answer: parseAutoCloseAnswer(formData),
    // the action's synthetic-date decision was made on the unlocked read above: the RPC refuses (stale) if the row changed since
    expectSynthetic: (beforeRow as { synthetic_end_date?: boolean | null } | null)?.synthetic_end_date ?? null,
  })
  if (!('id' in saved)) return saved

  // Pure comparison against the row we already read — resolved here so the
  // background block doesn't have to re-read anything to decide.
  const prev = beforeRow as IdofEntryLike | null
  const isImported = prev?.import_source != null
  const countsChanged = !!prev && !isImported
    && idofCountsChanged(prev, { ...prev, ...(payload as object) } as IdofEntryLike)

  afterIdofWrite(async () => {
    const detachmentName = await fetchDetachmentName(supabase, detachmentId)
    await notifyAfterIDOFWrite(supabase, detachmentId, before, { op: 'update', detachmentName })
    if (countsChanged) {
      await notifyAccountingAfterIdofWrite(supabase, {
        idofId, detachmentId, detachmentName: detachmentName ?? 'this detachment', op: 'update',
      })
    }
  })

  redirectAfterSave(withClosedStoreNotice(withQueryParam(`/dashboard/admin/clients/detachments/${detachmentId}`, 'idofSaved', detachmentId), saved), formData)
}

export async function deleteIdof(detachmentId: string, idofId: string): Promise<{ deleted: boolean }> {
  await requireAdmin()
  const gate = await requireAdminSectionEdit('clients', 'delete IDOF lines')
  if (!gate.ok) throw new Error(gate.error)
  const supabase = await createClient()
  // Defense-in-depth mirror of the updateIdof guard above — a report-owned
  // row must never be deleted from IDOF (only the report's own reject/
  // unapprove flow may remove its ledger row).
  const { data: guardRow } = await supabase
    .from('idof_entries').select('augmentation_report_id').eq('id', idofId).maybeSingle()
  if ((guardRow as { augmentation_report_id?: string | null } | null)?.augmentation_report_id) {
    console.warn('[deleteIdof] blocked: row is owned by an augmentation report', { idofId })
    return { deleted: false }
  }
  const before = await snapshotStandards(supabase, detachmentId)
  // supabase-js RESOLVES errors rather than throwing (CLAUDE.md) — the old
  // code never read `.error` at all, so a failed delete still reported
  // { deleted: true } and fired the notify/revalidate side effects for a row
  // that was never touched. `{ count: 'exact' }` also reports the true
  // matched-row count: a delete that matches nothing (row already gone, or
  // RLS silently filtered it) resolves with no error AND count 0 — that is
  // "nothing happened", not a success, so it gets the same { deleted: false }
  // IdofRowActions already renders without a toast (see its onDelete).
  // The delete goes through delete_idof_entry (detachment-row lock first, like save_idof_entry): deleting a line can make ANOTHER line the
  // store's last, and it must serialize with the nightly close. authz-ok: requireAdmin() + requireAdminSectionEdit('clients') above (active admin).
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: del, error } = await (createAdminClient() as any).rpc('delete_idof_entry', { p_detachment_id: detachmentId, p_id: idofId })
  if (error) throw new Error(error.message)
  const outcome = (Array.isArray(del) ? del[0] : null) as { outcome?: string } | null
  if (outcome?.outcome !== 'deleted') return { deleted: false }
  afterIdofWrite(async () => {
    const detachmentName = await fetchDetachmentName(supabase, detachmentId)
    await notifyAfterIDOFWrite(supabase, detachmentId, before, { op: 'delete', detachmentName })
  })
  revalidatePath(`/dashboard/admin/clients/detachments/${detachmentId}`)
  return { deleted: true }
}

// Duplicate is no longer an insert-then-edit action: the row action opens /idofs/new?duplicate=<idofId>, an UNSAVED prefilled create form
// (build-duplicate-prefill.ts) whose Save goes through createIdof -> save_idof_entry, so a qualifying copy cannot be committed without its
// "close automatically?" answer and abandoning the form leaves nothing behind.

export async function flagIdof(
  detachmentId: string,
  idofId: string,
  _prev: { error?: string },
  formData: FormData,
): Promise<{ error?: string }> {
  await requireAdmin()
  const gate = await requireSectionEdit('clients')
  if (!gate.ok) return { error: gate.error }
  const reason = ((formData.get('reason') as string) ?? '').trim()
  if (!reason) return { error: 'Please enter a reason.' }
  const supabase = await createClient()
  const { error } = await supabase
    .from('idof_entries')
    .update({ flag_missing_data_reason: reason } as never)
    .eq('id', idofId)
  if (error) return { error: error.message }
  revalidatePath(`/dashboard/admin/clients/detachments/${detachmentId}`)
  return {}
}

export async function unflagIdof(detachmentId: string, idofId: string): Promise<void> {
  await requireAdmin()
  const gate = await requireSectionEdit('clients')
  if (!gate.ok) throw new Error(gate.error)
  const supabase = await createClient()
  const { error } = await supabase
    .from('idof_entries')
    .update({ flag_missing_data_reason: null } as never)
    .eq('id', idofId)
  // The client toasts "flag cleared" when this resolves, so a failed update must reject, not pass silently.
  if (error) {
    console.error('[unflagIdof] update failed', { error })
    throw new Error('Could not clear the missing-data flag — reload and try again.')
  }
  revalidatePath(`/dashboard/admin/clients/detachments/${detachmentId}`)
}

/**
 * Reconcile a shift's IDOF hours_per_day to the configured duty-window length.
 * The IDOF is the SIGNED record — this is a confirmed, audited write, never a
 * silent one. Admin-only (Q3): role check + Clients section-edit gate.
 * Updates every selected contributing row (multi-row stores), each audited.
 *
 * `shift` is caller-attested (used only for audit metadata); the DB read is
 * scoped by `idofIds` + `detachmentId`, not by shift — the caller passes the
 * rows it already resolved for the shift.
 */
export async function matchIdofHours(input: {
  detachmentId: string
  shift: 'ds' | 'ns'
  idofIds: string[]
  newHours: number
  reason?: string
  // Default true. A caller that router.refresh()es itself passes false so the
  // action response doesn't also carry a full re-render (bulkResolveDrift loops
  // this per item; DutyCells' popover has no refresh and keeps the default).
  revalidate?: boolean
}): Promise<{ ok?: true; error?: string }> {
  await requireAdmin()
  const gate = await requireSectionEdit('clients')
  if (!gate.ok) return { error: 'You do not have permission to edit the signed IDOF record.' }

  const { detachmentId, shift, idofIds, newHours, reason } = input
  if (!Number.isFinite(newHours) || newHours <= 0 || newHours > 24) return { error: 'Invalid hours value.' }
  if (!idofIds.length) return { error: 'No IDOF rows selected.' }

  const supabase = await createClient()
  const { data: rows, error: readErr } = await supabase
    .from('idof_entries')
    .select('id, hours_per_day, idof_number, detachment_id')
    .in('id', idofIds)
    .eq('detachment_id', detachmentId)
  if (readErr) return { error: readErr.message }

  // hours_per_day is exact `numeric`; duty hours are whole/half-hour increments
  // (exactly representable), so strict `!==` is safe and deliberately mirrors
  // isDutyIdofDrift() — the resolve action and the drift signal stay in lockstep.
  const targets = ((rows ?? []) as { id: string; hours_per_day: number; idof_number: string | null }[])
    .filter((r) => Number(r.hours_per_day) !== newHours)
  if (!targets.length) return { ok: true } // idempotent no-op

  const before = await snapshotStandards(supabase, detachmentId)
  const { error: upErr } = await supabase
    .from('idof_entries')
    .update({ hours_per_day: newHours } as never)
    .in('id', targets.map((r) => r.id))
  if (upErr) return { error: upErr.message }

  // Stamp the deliberate reconciliation (when + who) for the "Last reconciled"
  // indicator. Non-fatal: the IDOF rows are already updated, so a failed stamp
  // only leaves the indicator stale — log instead of failing the whole resolve.
  const { data: { user: stampUser } } = await supabase.auth.getUser()
  const { error: stampErr } = await supabase
    .from('detachments')
    .update({ drift_reconciled_at: new Date().toISOString(), drift_reconciled_by: stampUser?.id ?? null } as never)
    .eq('id', detachmentId)
  if (stampErr) console.error('[matchIdofHours] drift_reconciled stamp failed', { error: stampErr })

  // Notify + audit are both write-only side effects — nothing the revalidated
  // page reads. The `drift_reconciled` stamp above deliberately stays in-path
  // because the "Last reconciled" indicator renders from it on revalidate.
  afterIdofWrite(async () => {
    const detachmentName = await fetchDetachmentName(supabase, detachmentId)
    await notifyAfterIDOFWrite(supabase, detachmentId, before, { op: 'update', detachmentName })

    for (const r of targets) {
      await logAuditEvent({
        action: AUDIT_ACTIONS.idof.hours_match,
        resourceType: 'idof_entry',
        resourceId: r.id,
        metadata: {
          detachment_id: detachmentId, shift, idof_number: r.idof_number,
          from: Number(r.hours_per_day), to: newHours, reason: reason ?? null,
        },
      })
    }
  })

  // revalidate:false — the caller (bulkResolveDrift → BulkResolveDrift modal) router.refresh()es (one render per click).
  if (input.revalidate !== false) {
    // SA manpower + soundoff pages read idof_entries directly; enumerate every SA
    // client portal here (add a new client's paths when its portal is added).
    for (const p of [
      '/dashboard/reports/securityassistant/mcdonalds/manpower',
      '/dashboard/reports/securityassistant/planet-sports/manpower',
      '/dashboard/reports/securityassistant/mcdonalds/soundoff',
      '/dashboard/reports/securityassistant/planet-sports/soundoff',
    ]) revalidatePath(p)
    revalidatePath(`/dashboard/admin/clients/detachments/${detachmentId}`)
  }
  return { ok: true }
}

/**
 * Reverse a previous `matchIdofHours` (the "Set IDOF" / bulk IDOF direction):
 * restore each contributing IDOF row to its own pre-resolve hours, re-snapshot
 * + notify tier-crossing, clear the reconciliation stamp (the resolve no longer
 * stands), and audit each row under `idof.hours_unmatch`. Admin-only — this
 * rewrites SIGNED records. `rows` carries the prior hours the caller captured
 * before the resolve (rows may have differed, so each is restored individually).
 */
export async function restoreIdofHours(input: {
  detachmentId: string
  shift: 'ds' | 'ns'
  rows: { idofId: string; priorHours: number }[]
  reason?: string
  /** Default true. undoMatchIdofHours passes false: the bulk modal's doUndoIdof router.refresh()es itself. */
  revalidate?: boolean
}): Promise<{ ok?: true; error?: string }> {
  await requireAdmin()
  const gate = await requireSectionEdit('clients')
  if (!gate.ok) return { error: 'You do not have permission to edit the signed IDOF record.' }

  const { detachmentId, shift, rows, reason } = input
  if (!rows.length) return { error: 'No IDOF rows to restore.' }
  for (const r of rows) {
    if (!Number.isFinite(r.priorHours) || r.priorHours <= 0 || r.priorHours > 24) {
      return { error: 'Invalid prior hours value.' }
    }
  }

  const supabase = await createClient()
  const priorById = new Map(rows.map((r) => [r.idofId, r.priorHours]))
  const { data: current, error: readErr } = await supabase
    .from('idof_entries')
    .select('id, hours_per_day, idof_number, detachment_id')
    .in('id', Array.from(priorById.keys()))
    .eq('detachment_id', detachmentId)
  if (readErr) return { error: readErr.message }

  const targets = ((current ?? []) as { id: string; hours_per_day: number; idof_number: string | null }[])
    .filter((r) => priorById.has(r.id) && Number(r.hours_per_day) !== priorById.get(r.id))
  if (!targets.length) return { ok: true } // idempotent no-op (already at prior hours)

  const before = await snapshotStandards(supabase, detachmentId)
  // Restore each row to its own prior hours (one update per row — priors differ).
  // On a mid-loop failure we bail BEFORE clearing the stamp below: a partial
  // restore deliberately leaves drift_reconciled_at/_by set, so the indicator
  // keeps reflecting the last COMPLETE reconciliation rather than a half-undone
  // state. A retry is safe — already-restored rows fall out via the no-op filter.
  for (const t of targets) {
    const { error: upErr } = await supabase
      .from('idof_entries')
      .update({ hours_per_day: priorById.get(t.id) } as never)
      .eq('id', t.id)
    if (upErr) return { error: upErr.message }
  }

  // The reconciliation no longer stands → clear both stamp columns.
  const { error: stampErr } = await supabase
    .from('detachments')
    .update({ drift_reconciled_at: null, drift_reconciled_by: null } as never)
    .eq('id', detachmentId)
  if (stampErr) console.error('[restoreIdofHours] stamp clear failed', { error: stampErr })

  // Same split as matchIdofHours: the stamp clear above is read by the page on
  // revalidate, the notify + audit writes are not.
  afterIdofWrite(async () => {
    const detachmentName = await fetchDetachmentName(supabase, detachmentId)
    await notifyAfterIDOFWrite(supabase, detachmentId, before, { op: 'update', detachmentName })

    for (const t of targets) {
      await logAuditEvent({
        action: AUDIT_ACTIONS.idof.hours_unmatch,
        resourceType: 'idof_entry',
        resourceId: t.id,
        metadata: {
          detachment_id: detachmentId, shift, idof_number: t.idof_number,
          from: Number(t.hours_per_day), to: priorById.get(t.id), reason: reason ?? 'Undo reconciliation',
        },
      })
    }
  })

  // revalidate:false — the caller (undoMatchIdofHours → BulkResolveDrift doUndoIdof) router.refresh()es (one render per click).
  if (input.revalidate !== false) {
    for (const p of [
      '/dashboard/reports/securityassistant/mcdonalds/manpower',
      '/dashboard/reports/securityassistant/planet-sports/manpower',
      '/dashboard/reports/securityassistant/mcdonalds/soundoff',
      '/dashboard/reports/securityassistant/planet-sports/soundoff',
    ]) revalidatePath(p)
    revalidatePath(`/dashboard/admin/clients/detachments/${detachmentId}`)
  }
  return { ok: true }
}

export type IdofAccountingMarkResult =
  | { ok: true; changed: string[]; informed: string | null; confirmed: string | null; informedBy?: string; confirmedByName?: string }
  | { error: string; informed?: string | null; confirmed?: string | null; informedBy?: string; confirmedByName?: string }

const IDOF_ENTRY_GONE = 'This entry is no longer available. Refresh the page.'
const IDOF_ACCOUNTING_FAILED =
  "Couldn't save the accounting date. You may not have permission; refresh and try again."

/**
 * One-click "Sent today" / "Acknowledged today" from the ledger's Accounting column.
 * Each date column is its own UPDATE ... WHERE col IS NULL, so a date that is already
 * set is never overwritten (this also keeps it safe against accounting-notify's
 * automatic informed-stamp racing it). `confirmed` fills a blank informed date too
 * (confirmed first, then informed). A count of 0 on an UPDATE is inconclusive (already
 * set, row gone, or filtered by RLS), so success is judged by a final scoped re-read:
 * informed => informed is set; confirmed => both are set. Changing or clearing a
 * date stays in the edit form. `informedBy` is the display name the trigger stamped
 * for the informed date (omitted when unknown), so the cell can paint it without a refresh.
 * `confirmedByName` (optional, 'confirmed' only) is the free-text name of whoever at Accounting acknowledged it:
 * trimmed, blank = none, over 120 characters is refused before any write. It rides in the SAME null-only UPDATE as
 * the date, so it is written only when this click sets the date and never replaces an earlier acknowledgement's name.
 */
export async function markIdofAccountingToday(
  detachmentId: string,
  idofId: string,
  kind: 'informed' | 'confirmed',
  confirmedByName?: string | null,
): Promise<IdofAccountingMarkResult> {
  await requireAdmin()
  const gate = await requireSectionEdit('clients')
  if (!gate.ok) return { error: gate.error }

  // Runtime checks: server actions are directly callable with any argument.
  if (kind !== 'informed' && kind !== 'confirmed') return { error: 'Unknown accounting date.' }
  if (typeof detachmentId !== 'string' || !UUID_RE.test(detachmentId)
    || typeof idofId !== 'string' || !UUID_RE.test(idofId)) {
    return { error: IDOF_ENTRY_GONE }
  }
  const ackName = kind === 'confirmed' ? cleanAckByName(confirmedByName) : null
  if (ackByNameTooLong(ackName)) return { error: ACK_BY_NAME_TOO_LONG }

  const supabase = await createClient()
  const { data: owned, error: ownedErr } = await supabase
    .from('idof_entries')
    .select('id, augmentation_report_id')
    .eq('id', idofId)
    .eq('detachment_id', detachmentId)
    .maybeSingle()
  if (ownedErr) {
    console.error('[idof-accounting-mark] ownership read failed', { detachmentId, idofId, code: ownedErr.code, error: ownedErr })
    return { error: IDOF_ENTRY_GONE }
  }
  if (!owned) return { error: IDOF_ENTRY_GONE }
  // Same single-writer guard as updateIdof / deleteIdof: a report-owned row is the report's alone.
  if ((owned as { augmentation_report_id?: string | null }).augmentation_report_id) {
    return { error: 'This entry is owned by an approved augmentation report. Edit it from the report queue instead.' }
  }

  const today = getRequestTodayPHT()
  const columns = kind === 'confirmed'
    ? (['accounting_confirmed_at', 'accounting_informed_at'] as const)
    : (['accounting_informed_at'] as const)

  const changed: string[] = []
  let writeFailed = false
  for (const col of columns) {
    const { error, count } = await supabase
      .from('idof_entries')
      .update(
        { [col]: today, ...(col === 'accounting_confirmed_at' && ackName ? { accounting_confirmed_by_name: ackName } : {}) } as never,
        { count: 'exact' },
      )
      .eq('id', idofId)
      .eq('detachment_id', detachmentId)
      .is(col, null)
    if (error) {
      console.error('[idof-accounting-mark] update failed', { detachmentId, idofId, code: error.code, error })
      writeFailed = true
      break
    }
    if (count === 1) changed.push(col)
  }

  // Audit whatever actually committed, once, before anything else can fail: a retry's
  // UPDATE matches 0 rows for a column that is already set, so it is never audited twice.
  if (changed.length > 0) {
    await logAuditEvent({
      action: AUDIT_ACTIONS.idof.accounting_mark,
      resourceType: 'idof_entry',
      resourceId: idofId,
      metadata: {
        detachment_id: detachmentId,
        kind,
        changed,
        dates: Object.fromEntries(changed.map((c) => [c, today])),
        // The name is personal free text: log only that one was recorded, never the value (hard rule h14).
        ...(ackName && changed.includes('accounting_confirmed_at') ? { confirmedByNameSet: true } : {}),
      },
    })
    revalidatePath(`/dashboard/admin/clients/detachments/${detachmentId}`)
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: after, error: readErr } = await (supabase as any)
    .from('idof_entries')
    .select(`accounting_informed_at, accounting_confirmed_at, accounting_confirmed_by_name, ${IDOF_INFORMED_BY_EMBED}`)
    .eq('id', idofId)
    .eq('detachment_id', detachmentId)
    .maybeSingle()
  if (readErr) {
    console.error('[idof-accounting-mark] re-read failed', { detachmentId, idofId, code: readErr.code, error: readErr })
    return { error: IDOF_ENTRY_GONE }
  }
  if (!after) return { error: IDOF_ENTRY_GONE }

  const dates = after as {
    accounting_informed_at: string | null
    accounting_confirmed_at: string | null
    accounting_confirmed_by_name?: string | null
    informed_by_profile?: { full_name: string | null } | null
  }
  const informed = dates.accounting_informed_at ?? null
  const confirmed = dates.accounting_confirmed_at ?? null
  // Only meaningful while a sent date is set; omitted (not null) when unknown.
  const informedBy = (informed !== null ? informedByName(dates) : null) ?? undefined
  // Only meaningful while an acknowledged date is set; omitted (not null) when not recorded.
  const confirmedName = (confirmed !== null ? cleanAckByName(dates.accounting_confirmed_by_name) : null) ?? undefined
  const by = { ...(informedBy ? { informedBy } : {}), ...(confirmedName ? { confirmedByName: confirmedName } : {}) }
  const holds = kind === 'informed' ? informed !== null : informed !== null && confirmed !== null
  if (writeFailed || !holds) return { error: IDOF_ACCOUNTING_FAILED, informed, confirmed, ...by }

  if (changed.length === 0) revalidatePath(`/dashboard/admin/clients/detachments/${detachmentId}`)
  return { ok: true, changed, informed, confirmed, ...by }
}

// ---------------------------------------------------------------------------
// findIdofNumberMatches — read-only duplicate-number lookup for the IDOF form.
// Never blocks a save: the form shows a note (same detachment, normal when one
// IDOF covers several posts) or an amber warning (another detachment) and
// treats `{ error }` as "no warning".
// ---------------------------------------------------------------------------
const IDOF_NUMBER_MAX_LEN = 100
const IDOF_MATCH_LIMIT = 3

export type IdofNumberMatch = {
  id: string
  detachmentId: string
  detachmentName: string
  /** The post label the ledger shows (post_assignment). */
  post: string
  startDate: string | null
  /** The match's edit page. */
  href: string
}
export type IdofNumberMatchesResult =
  | { error: string }
  | { foreign: IdofNumberMatch[]; foreignTotal: number; local: IdofNumberMatch[]; localTotal: number }

/** Escape LIKE metacharacters so ilike behaves as a case-insensitive EXACT match. */
function escapeLikeExact(s: string): string {
  return s.replace(/[\\%_]/g, (c) => `\\${c}`)
}

export async function findIdofNumberMatches(
  detachmentId: string,
  idofNumber: string,
  excludeId?: string | null,
): Promise<IdofNumberMatchesResult> {
  await requireAdmin()
  const gate = await requireSectionEdit('clients')
  if (!gate.ok) return { error: gate.error }

  if (typeof detachmentId !== 'string' || !UUID_RE.test(detachmentId)) return { error: 'Invalid detachment.' }
  if (excludeId != null && (typeof excludeId !== 'string' || !UUID_RE.test(excludeId))) {
    return { error: 'Invalid IDOF.' }
  }
  const number = typeof idofNumber === 'string' ? idofNumber.trim() : ''
  const empty = { foreign: [], foreignTotal: 0, local: [], localTotal: 0 }
  if (number === '') return empty
  if (number.length > IDOF_NUMBER_MAX_LEN) return { error: 'IDOF number is too long.' }

  const supabase = await createClient()
  const pattern = escapeLikeExact(number)

  const run = async (scope: 'foreign' | 'local') => {
    let q = supabase
      .from('idof_entries')
      .select('id, detachment_id, post_assignment, start_date, detachment:detachments!detachment_id(name)', { count: 'exact' })
      .ilike('idof_number', pattern)
    q = scope === 'local' ? q.eq('detachment_id', detachmentId) : q.neq('detachment_id', detachmentId)
    if (excludeId) q = q.neq('id', excludeId)
    return q
      .order('start_date', { ascending: false })
      .order('id', { ascending: true })
      .limit(IDOF_MATCH_LIMIT)
  }

  const [foreignRes, localRes] = await Promise.all([run('foreign'), run('local')])
  const failed = foreignRes.error ?? localRes.error
  if (failed) {
    console.error('[idof-number-matches] lookup failed', { detachmentId, code: failed.code, error: failed })
    return { error: "Couldn't check this IDOF number." }
  }

  type Row = {
    id: string
    detachment_id: string
    post_assignment: string | null
    start_date: string | null
    detachment: { name: string | null } | { name: string | null }[] | null
  }
  const toMatch = (r: Row): IdofNumberMatch => {
    const det = Array.isArray(r.detachment) ? r.detachment[0] : r.detachment
    return {
      id: r.id,
      detachmentId: r.detachment_id,
      detachmentName: det?.name ?? 'another detachment',
      post: r.post_assignment ?? '',
      startDate: r.start_date ?? null,
      href: `/dashboard/admin/clients/detachments/${r.detachment_id}/idofs/${r.id}`,
    }
  }
  const rows = (res: { data: unknown }) => ((res.data ?? []) as Row[]).slice(0, IDOF_MATCH_LIMIT).map(toMatch)
  return {
    foreign: rows(foreignRes),
    foreignTotal: foreignRes.count ?? 0,
    local: rows(localRes),
    localTotal: localRes.count ?? 0,
  }
}
