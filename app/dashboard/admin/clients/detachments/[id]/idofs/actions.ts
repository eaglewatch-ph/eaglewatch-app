'use server'

import { redirect, RedirectType } from 'next/navigation'
import { revalidatePath } from 'next/cache'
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
import { parseIdofForm, parseAutoCloseAnswer, loadedLineKey } from './parse-idof-form'
import { validateIdof, applySyntheticEndDate } from './validate-idof'
import { saveIdofViaRpc, afterIdofWrite, IDOF_STALE, type IdofSaveResult, type RpcSaved } from './save-idof'
import { UUID_RE } from '@/lib/uuid'
import { isRealDate } from '@/lib/detachments/termination'
import { changeIdofHoursViaRpc, undoIdofHoursViaRpc, type IdofHoursLine, type IdofHoursUndo } from './idof-hours-change'

/** The store closed itself (auto-close) before this save landed: the line is saved, and the admin is told once. */
function closedStoreDate(saved: RpcSaved): string | undefined {
  return saved.storeStatus === 'terminated' && saved.storeEndDate ? saved.storeEndDate : undefined
}

function withClosedStoreNotice(url: string, saved: RpcSaved): string {
  const closedOn = closedStoreDate(saved)
  return closedOn ? withQueryParam(url, 'idofStoreClosed', closedOn) : url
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

// What the View window (IdofRowActions) has no inputs for. Its save (quick_edit) leaves these out of the payload, so the stored
// values stay; the full Edit form writes them as posted.
const NOT_IN_QUICK_EDIT = [
  'photo_urls', 'reported_by', 'reported_by_employee_id', 'reported_date', 'received_by', 'received_date',
  'accounting_informed_at', 'accounting_confirmed_at', 'accounting_confirmed_by_name',
]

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
  // Refused when the line changed since the form was opened (or cannot be read): loadedLineKey says what is compared.
  if (!beforeRow || formData.get('loaded_line') !== loadedLineKey(beforeRow)) return { error: IDOF_STALE }
  // Validated after the report-owned guard so that denial keeps its own text; the
  // raw start_date again (blank falls back to today in the parser).
  const invalid = validateIdof(
    { ...parsed, start_date: formData.get('start_date') as string | null },
    { mode: 'update', original: beforeRow as { end_date?: string | null; synthetic_end_date?: boolean; post_type?: string | null } | null },
  )
  if (invalid) return invalid
  // Imported rows keep their synthesized end date unless a real one is typed.
  const payload: Record<string, unknown> = { ...applySyntheticEndDate(basePayload, beforeRow as { synthetic_end_date?: boolean | null } | null) }
  if (formData.get('quick_edit') === '1') for (const key of NOT_IN_QUICK_EDIT) delete payload[key]
  const before = await snapshotStandards(supabase, detachmentId)
  const { hours_per_day, start_date, end_date } = beforeRow as { hours_per_day?: number | null; start_date?: string | null; end_date?: string | null }
  const saved = await saveIdofViaRpc({
    op: 'update', detachmentId, idofId, actorId: gate.access.userId, payload, answer: parseAutoCloseAnswer(formData),
    // the synthetic-date decision and the loaded_line comparison were made on the unlocked read above: the RPC refuses (stale) if the row changed since
    expectLine: { hours_per_day: hours_per_day ?? null, start_date: start_date ?? null, end_date: end_date ?? null },
    expectSynthetic: (beforeRow as { synthetic_end_date?: boolean | null } | null)?.synthetic_end_date ?? null,
  })
  if (!('id' in saved)) return saved

  // Pure comparison against the row we already read — resolved here so the
  // background block doesn't have to re-read anything to decide.
  const prev = beforeRow as IdofEntryLike | null
  const isImported = prev?.import_source != null
  const countsChanged = !!prev && !isImported
    && idofCountsChanged(prev, { ...prev, ...payload } as IdofEntryLike)

  afterIdofWrite(async () => {
    const detachmentName = await fetchDetachmentName(supabase, detachmentId)
    await notifyAfterIDOFWrite(supabase, detachmentId, before, { op: 'update', detachmentName })
    if (countsChanged) {
      await notifyAccountingAfterIdofWrite(supabase, {
        idofId, detachmentId, detachmentName: detachmentName ?? 'this detachment', op: 'update',
      })
    }
  })

  // The View window stays where it is: a redirect would drop ?tab and remount the store form (losing unsaved typing). It tags the URL itself.
  if (formData.get('quick_edit') === '1') {
    revalidatePath(`/dashboard/admin/clients/detachments/${detachmentId}`)
    return { saved: { storeClosedOn: closedStoreDate(saved) } }
  }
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

/** The detachment page and every SA client portal that reads idof_entries (add a new client's paths when its portal is added). */
function revalidateIdofHoursPages(detachmentId: string): void {
  for (const p of [
    '/dashboard/reports/securityassistant/mcdonalds/manpower',
    '/dashboard/reports/securityassistant/planet-sports/manpower',
    '/dashboard/reports/securityassistant/mcdonalds/soundoff',
    '/dashboard/reports/securityassistant/planet-sports/soundoff',
  ]) revalidatePath(p)
  revalidatePath(`/dashboard/admin/clients/detachments/${detachmentId}`)
}

type IdofHoursRow = { id: string; idof_number: string | null; hours_per_day?: number | null }

/** For the audit entries only, so a failed read leaves them without an IDOF number instead of failing the change. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function readIdofHoursRows(supabase: any, detachmentId: string, ids: string[]): Promise<Map<string, IdofHoursRow>> {
  const { data, error } = await supabase
    .from('idof_entries').select('id, idof_number, hours_per_day').in('id', ids).eq('detachment_id', detachmentId)
  if (error) console.error('[idof-hours] audit read failed', { detachmentId, error })
  return new Map(((data ?? []) as IdofHoursRow[]).map((r) => [r.id, r]))
}

const validHours = (h: number): boolean => Number.isFinite(h) && h > 0 && h <= 24

/**
 * Reconcile a shift's IDOF hours to the configured duty-window length, FROM A DATE: each line keeps its old hours before
 * `fromDate` (the RPC ends it the day before and starts a copy). The IDOF is the SIGNED record — this is a confirmed,
 * audited write, never a silent one. Active admin with Clients section-edit (the write runs as service_role).
 *
 * `shift` is caller-attested (used only for audit metadata); `lines` are the rows as the screen showed them, and the RPC
 * refuses the whole change if any of them reads differently now. `undo` is what restoreIdofHours takes back.
 */
export async function matchIdofHours(input: {
  detachmentId: string
  shift: 'ds' | 'ns'
  lines: IdofHoursLine[]
  /** YYYY-MM-DD, today or earlier in PHT: the button settles a difference that exists today. */
  fromDate: string
  newHours: number
  reason?: string
  // Default true. A caller that router.refresh()es itself passes false so the
  // action response doesn't also carry a full re-render (bulkResolveDrift loops
  // this per item; DutyCells' popover has no refresh and keeps the default).
  revalidate?: boolean
}): Promise<{ ok?: true; error?: string; undo?: IdofHoursUndo; unchanged?: true }> {
  await requireAdmin()
  const gate = await requireAdminSectionEdit('clients', 'edit IDOF lines')
  if (!gate.ok) return { error: gate.error }

  const { detachmentId, shift, lines, fromDate, newHours, reason } = input
  if (!validHours(newHours)) return { error: 'Invalid hours value.' }
  if (!lines?.length) return { error: 'No IDOF rows selected.' }
  if (typeof fromDate !== 'string' || !isRealDate(fromDate)) return { error: 'Pick the date the new hours start on.' }
  if (fromDate > getRequestTodayPHT()) return { error: 'The new hours cannot start after today.' }

  const supabase = await createClient()
  const before = await snapshotStandards(supabase, detachmentId)
  const changed = await changeIdofHoursViaRpc({
    detachmentId, lines, fromDate, before: null, after: newHours, actorId: gate.access.userId,
  })
  if ('error' in changed) return { error: changed.error }
  if (!changed.lines.length) return { ok: true, unchanged: true } // every line already had these hours: nothing written

  // Stamp the deliberate reconciliation (when + who) for the "Last reconciled"
  // indicator. Non-fatal: the IDOF rows are already updated, so a failed stamp
  // only leaves the indicator stale — log instead of failing the whole resolve.
  const { error: stampErr } = await supabase
    .from('detachments')
    .update({ drift_reconciled_at: new Date().toISOString(), drift_reconciled_by: gate.access.userId } as never)
    .eq('id', detachmentId)
  if (stampErr) console.error('[matchIdofHours] drift_reconciled stamp failed', { error: stampErr })

  // Notify + audit are both write-only side effects — nothing the revalidated
  // page reads. The `drift_reconciled` stamp above deliberately stays in-path
  // because the "Last reconciled" indicator renders from it on revalidate.
  afterIdofWrite(async () => {
    const detachmentName = await fetchDetachmentName(supabase, detachmentId)
    await notifyAfterIDOFWrite(supabase, detachmentId, before, { op: 'update', detachmentName })

    const rows = await readIdofHoursRows(supabase, detachmentId, changed.lines.map((l) => l.id))
    for (const l of changed.lines) {
      await logAuditEvent({
        action: AUDIT_ACTIONS.idof.hours_match,
        resourceType: 'idof_entry',
        resourceId: l.id,
        metadata: {
          detachment_id: detachmentId, shift, idof_number: rows.get(l.id)?.idof_number ?? null,
          from_date: fromDate, idof_id: l.id, new_idof_id: l.new_id,
          from: l.old_hours, to: newHours, reason: reason ?? null,
        },
      })
    }
  })

  // revalidate:false — the caller (bulkResolveDrift → BulkResolveDrift modal) router.refresh()es (one render per click).
  if (input.revalidate !== false) revalidateIdofHoursPages(detachmentId)
  return { ok: true, undo: changed }
}

/**
 * Reverse a previous `matchIdofHours` (the "Set IDOF" / bulk IDOF direction): the RPC deletes each copy and gives the
 * first line back its end date and hours, or refuses everything when a line changed since. Then re-snapshot + notify
 * tier-crossing, clear the reconciliation stamp (the resolve no longer stands), and audit each line under
 * `idof.hours_unmatch`. Same gate as matchIdofHours — this rewrites SIGNED records.
 */
export async function restoreIdofHours(input: {
  detachmentId: string
  shift: 'ds' | 'ns'
  undo: IdofHoursUndo
  reason?: string
  /** Default true. undoMatchIdofHours passes false: the bulk modal's doUndoIdof router.refresh()es itself. */
  revalidate?: boolean
}): Promise<{ ok?: true; error?: string }> {
  await requireAdmin()
  const gate = await requireAdminSectionEdit('clients', 'edit IDOF lines')
  if (!gate.ok) return { error: gate.error }

  const { detachmentId, shift, undo, reason } = input
  if (!undo?.lines?.length || !undo.changedAt) return { error: 'No IDOF rows to restore.' }
  // The undo data came back from the browser: never let it write hours the change itself would refuse.
  if (!undo.lines.every((l) => validHours(Number(l.old_hours)))) return { error: 'Invalid prior hours value.' }

  const supabase = await createClient()
  const before = await snapshotStandards(supabase, detachmentId)
  // Read before the undo: it deletes the copies, whose hours are the "from" of each audit entry.
  const rows = await readIdofHoursRows(supabase, detachmentId, undo.lines.map((l) => l.new_id ?? l.id))
  const res = await undoIdofHoursViaRpc({ detachmentId, undo })
  if (res.error) return { error: res.error }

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

    for (const l of undo.lines) {
      const was = rows.get(l.new_id ?? l.id)
      await logAuditEvent({
        action: AUDIT_ACTIONS.idof.hours_unmatch,
        resourceType: 'idof_entry',
        resourceId: l.id,
        metadata: {
          detachment_id: detachmentId, shift, idof_number: was?.idof_number ?? null,
          idof_id: l.id, new_idof_id: l.new_id,
          from: was?.hours_per_day == null ? null : Number(was.hours_per_day), to: l.old_hours,
          reason: reason ?? 'Undo reconciliation',
        },
      })
    }
  })

  // revalidate:false — the caller (undoMatchIdofHours → BulkResolveDrift doUndoIdof) router.refresh()es (one render per click).
  if (input.revalidate !== false) revalidateIdofHoursPages(detachmentId)
  return { ok: true }
}

/**
 * "Hours changed on a date" from the store's IDOF list: correct one line's hours before a date and from it. Unlike the
 * Set IDOF button the date may be in the future and the hours before it may be corrected too. No drift stamp (nothing
 * was reconciled against a duty window). `tellAccounting` sends the same notice an edit of hours by hand does.
 */
export async function changeIdofHoursFromDate(input: {
  detachmentId: string
  line: IdofHoursLine
  fromDate: string
  hoursBefore: number
  hoursAfter: number
  tellAccounting: boolean
}): Promise<{ ok?: true; error?: string; unchanged?: true }> {
  await requireAdmin()
  const gate = await requireAdminSectionEdit('clients', 'edit IDOF lines')
  if (!gate.ok) return { error: gate.error }

  const { detachmentId, line, fromDate, hoursBefore, hoursAfter, tellAccounting } = input
  if (!validHours(hoursBefore) || !validHours(hoursAfter)) return { error: 'Enter hours above 0 and up to 24.' }
  if (!line?.id) return { error: 'No IDOF rows selected.' }
  if (typeof fromDate !== 'string' || !isRealDate(fromDate)) return { error: 'Pick the date the new hours start on.' }

  const supabase = await createClient()
  const before = await snapshotStandards(supabase, detachmentId)
  const changed = await changeIdofHoursViaRpc({
    detachmentId, lines: [line], fromDate, before: hoursBefore, after: hoursAfter, actorId: gate.access.userId,
  })
  if ('error' in changed) return { error: changed.error }
  if (!changed.lines.length) return { ok: true, unchanged: true }

  afterIdofWrite(async () => {
    const detachmentName = await fetchDetachmentName(supabase, detachmentId)
    await notifyAfterIDOFWrite(supabase, detachmentId, before, { op: 'update', detachmentName })

    const rows = await readIdofHoursRows(supabase, detachmentId, changed.lines.map((l) => l.id))
    for (const l of changed.lines) {
      await logAuditEvent({
        action: AUDIT_ACTIONS.idof.hours_change,
        resourceType: 'idof_entry',
        resourceId: l.id,
        metadata: {
          detachment_id: detachmentId, idof_number: rows.get(l.id)?.idof_number ?? null,
          from_date: fromDate, idof_id: l.id, new_idof_id: l.new_id,
          from: l.old_hours, to: hoursAfter, hours_before_date: hoursBefore,
        },
      })
      if (tellAccounting) {
        // The part(s) whose hours changed: the old line when a copy was made, and the part from the date.
        const parts = [
          l.new_id && Number(hoursBefore) !== Number(l.old_hours) ? l.id : null,
          Number(hoursAfter) !== Number(l.old_hours) ? l.new_id ?? l.id : null,
        ]
        for (const idofId of parts) {
          if (!idofId) continue
          await notifyAccountingAfterIdofWrite(supabase, {
            idofId, detachmentId, detachmentName: detachmentName ?? 'this detachment', op: 'update',
          })
        }
      }
    }
  })

  revalidateIdofHoursPages(detachmentId)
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
