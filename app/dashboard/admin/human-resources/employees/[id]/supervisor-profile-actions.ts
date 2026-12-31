'use server'

/* eslint-disable @typescript-eslint/no-explicit-any */
// supervisor_profiles is new (migration 20260514009000); the generated
// Database type is stale until next regen, so we cross the boundary via
// `(supabase as any)` per the repo convention documented in CLAUDE.md.

import { revalidatePath } from 'next/cache'
import { createClient } from '@/lib/supabase/server'
import { requireAdmin } from '@/lib/auth'
import { requireSectionEdit } from '@/lib/admin-rbac/require'
import { createAdminClient, createAdminClientAs } from '@/lib/supabase/admin'
import { logAuditEvent, AUDIT_ACTIONS } from '@/lib/audit-log'
import { isLicenseChanged } from '@/lib/doc201/license-changed'
import { isDefiniteRefusal } from '@/lib/supabase/idempotency'
import { writeFailure } from '@/lib/supabase/action-failure'
import { supervisorResultText } from '@/lib/employees/supervisor-results'

// `licenseBaseline` (key present, value may be null = no licence): the licence expiry now on file. Returned on success
// AND when a later write failed after the licence was written, so the form can advance its frozen original and a retry
// compares against what is really stored. Absent when nothing about the licence is known to have changed.
// `licenseChangedElsewhere`: set with `licenseBaseline` on an untouched-licence save when the on-file value differs from the
// form's frozen original (an import / renewal moved it after the page opened): the form shows a notice and repaints the field.
// `sinceBaseline` / `orderDateBaseline`: that date as now on file, after this save changed it.
type Result = {
  ok?: true; error?: string; licenseBaseline?: string | null; licenseChangedElsewhere?: true
  sinceBaseline?: string | null; orderDateBaseline?: string | null
}

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/
const LICENSE_CHANGED = 'The licence expiry changed since you opened this page. Refresh and try again.'
const LICENSE_SAVE_FAILED = 'Could not save the License Expiry — try again.'
const PROFILE_SAVE_FAILED = 'Could not save the supervisor profile — try again.'
const TRAINING_SAVE_FAILED = 'Could not save the trainings — try again.'
const ORDER_DATE_CHANGED = 'The Promotion Order Creation Date was changed elsewhere and was not saved. Reload the page and check it. The other fields were saved.'
const ORDER_DATE_SAVE_FAILED = 'Could not save the Promotion Order Creation Date — try again. The other fields were saved.'
const PAGE_OUT_OF_DATE = 'This page is out of date. Nothing was saved. Reload the page and try again.'

function dateOrNull(fd: FormData, key: string): string | null {
  const v = (fd.get(key) as string | null)?.trim()
  return v ? v : null
}

function textOrNull(fd: FormData, key: string): string | null {
  const v = (fd.get(key) as string | null)?.trim()
  return v ? v : null
}

export async function upsertSupervisorProfile(
  employeeId: string,
  _prev: Result,
  formData: FormData,
): Promise<Result> {
  // requireAdmin() is the role-check; requireSectionEdit is the CLASSIFICATION
  // axis on top of it. Neither is sufficient alone — requireSectionEdit returns
  // { ok: true } for every non-admin, and requireAdmin() admits an admin whose
  // classification is read-only on this section. Same pairing as the sibling
  // reclassify.ts:demoteSupervisorToGuard, which is the other write reachable
  // from this same profile page.
  //
  // 'human-resources' because the classification axis keys on the section the
  // CALLING PAGE lives under: the only caller is SupervisorProfileTab on
  // /dashboard/admin/human-resources/employees/[id].
  await requireAdmin()
  const gate = await requireSectionEdit('human-resources')
  if (!gate.ok) return { error: gate.error }
  const supabase = await createClient()

  // license_expiry_date lives on employees, not supervisor_profiles, so it gets its own write, FIRST: through
  // doc201_manual_license_write (compare-and-swap against the value the form was mounted with, plus the 'Edited by hand'
  // history event). Called whenever the user may have meant a licence change: after an earlier save wrote the licence and
  // a later write failed (or its response was lost), a retry targeting the on-file value is a no-op in the function,
  // while a skip here would report success for a value the user already moved away from.
  // The ONLY skip (#1693): the client says the field was never edited since its last confirmed baseline
  // (license_touched present and not '1') AND the typed value equals the frozen original. The server makes this call from
  // both fields, never from a client-side "unchanged" claim alone. Then the save is trainings/profile only: nothing about
  // the licence is written, so a licence moved elsewhere after the page opened (import, renewal) no longer refuses the
  // typed trainings; the on-file value is read fresh and handed back as the new baseline. 'Touched' never resets until a
  // result brings a baseline the input equals, so the lost-response retype (A to B committed, response lost, A typed back)
  // stays on the CAS path and cannot report a false success. Touched + licence moved elsewhere still refuses the whole
  // save (CHANGED), by design: the user asked for a licence value that would overwrite the newer one. A missing field
  // (an old client during a deploy) also takes the CAS path. The rest goes to supervisor_profiles via upsert.
  const licenseExpiryDate = dateOrNull(formData, 'license_expiry_date')
  if (!formData.has('license_expiry_date_original')) return { error: LICENSE_CHANGED }
  const licenseOriginal = dateOrNull(formData, 'license_expiry_date_original')
  // "Supervisor since" and the promotion order date are written only when the form changed them, against the value it was
  // opened with (`*_original`), so a page left open cannot undo a newer date.
  if (['start_date', 'promotion_order_date'].some((k) => formData.has(k) && !formData.has(`${k}_original`))) {
    return { error: PAGE_OUT_OF_DATE }
  }
  if ((licenseExpiryDate !== null && !ISO_DATE.test(licenseExpiryDate)) || (licenseOriginal !== null && !ISO_DATE.test(licenseOriginal))) {
    return { error: 'Enter the License Expiry as a valid date.' }
  }
  const skipLicense =
    formData.has('license_touched') && formData.get('license_touched') !== '1' && licenseExpiryDate === licenseOriginal
  // Spread into every result after this point: `licenseBaseline` (when known) and the changed-elsewhere flag.
  let licenseResult: { licenseBaseline?: string | null; licenseChangedElsewhere?: true } = {}
  if (skipLicense) {
    // Fresh read of the on-file licence. Admin client, like the RPC above and this page's own employee read
    // (page.tsx: the employees PII read is service-role): the caller already passed requireAdmin + requireSectionEdit,
    // and the session client's RLS could hide the row and make the read lie. A failed read must NOT fail the save:
    // return no baseline, so the form keeps its frozen original and the next licence edit goes through the CAS.
    try {
      const { data: row, error: readErr } = await (createAdminClient() as any)
        .from('employees').select('license_expiry_date').eq('id', employeeId).maybeSingle()
      if (!readErr && row) {
        const onFile = (row as { license_expiry_date: string | null }).license_expiry_date ?? null
        licenseResult = onFile !== licenseOriginal
          ? { licenseBaseline: onFile, licenseChangedElsewhere: true }
          : { licenseBaseline: onFile }
      }
    } catch { /* leave licenseResult empty */ }
  } else {
    const licenseFailure = { verb: 'Save', done: 'saved', refused: LICENSE_SAVE_FAILED }
    const { data: licenseData, error: licenseErr, status: licenseStatus } = await (createAdminClientAs(gate.access.userId) as any)
      .rpc('doc201_manual_license_write', {
        p: { employee_id: employeeId, expiry_date: licenseExpiryDate, prev_license: { expiry_date: licenseOriginal } },
      })
    if (licenseErr) {
      if (isLicenseChanged(licenseErr, licenseStatus)) return { error: LICENSE_CHANGED }
      // Any other raise from the function: fixed text (writeFailure would pass a P0001 message through). An uncertain
      // failure (the write may have committed) gets the may-already-be-saved text and NO baseline change.
      if (licenseErr.code === 'P0001' && isDefiniteRefusal(licenseErr, licenseStatus)) return { error: LICENSE_SAVE_FAILED }
      return { error: writeFailure(licenseErr, licenseStatus, licenseFailure).error }
    }
    // The licence is now `licenseExpiryDate` on file: written by this call, or already equal (a no-op).
    licenseResult = { licenseBaseline: licenseExpiryDate }
    if ((licenseData as { synced?: boolean } | null)?.synced === true) {
      void logAuditEvent({
        action: AUDIT_ACTIONS.employee.license_expiry_update, resourceType: 'employee', resourceId: employeeId,
        metadata: { synced: true },
      }).catch(() => {})
      revalidatePath(`/dashboard/admin/human-resources/employees/${employeeId}`)
    }
  }

  const since = dateOrNull(formData, 'start_date')
  const sinceOriginal = dateOrNull(formData, 'start_date_original')
  let dateResult: Pick<Result, 'sinceBaseline' | 'orderDateBaseline'> = {}
  if (since !== sinceOriginal) {
    const { data, error: sinceError } = await (supabase as any)
      .rpc('set_supervisor_since', { p_rows: [{ employee_id: employeeId, expected: sinceOriginal, date: since }] })
    if (sinceError) {
      console.error('[supervisor-profile] could not save "Supervisor since"', { employeeId, error: sinceError })
      return { error: PROFILE_SAVE_FAILED, ...licenseResult }
    }
    const refused = supervisorResultText('set_supervisor_since', data?.[0]?.result)
    if (refused) return { error: refused, ...licenseResult }
    dateResult = { sinceBaseline: since }
  }
  const orderDate = dateOrNull(formData, 'promotion_order_date')
  const orderOriginal = dateOrNull(formData, 'promotion_order_date_original')

  const { data: { user } } = await supabase.auth.getUser()

  const payload = {
    employee_id: employeeId,
    license_type: textOrNull(formData, 'license_type'),
    screening_start_date: dateOrNull(formData, 'screening_start_date'),
    screening_date: dateOrNull(formData, 'screening_date'),
    screening_remarks: textOrNull(formData, 'screening_remarks'),
    updated_at: new Date().toISOString(),
    updated_by: user?.id ?? null,
  }

  const { error } = await (supabase as any)
    .from('supervisor_profiles')
    .upsert(payload, { onConflict: 'employee_id' })
  if (error) return { error: PROFILE_SAVE_FAILED, ...licenseResult, ...dateResult }
  // The promotion order date is written on its own, and only over the value the form was opened with. A refusal is answered
  // after the trainings, so that its text stays true.
  let orderRefusal: string | null = null
  if (orderDate !== orderOriginal) {
    const update = (supabase as any).from('supervisor_profiles').update({ promotion_order_date: orderDate }).eq('employee_id', employeeId)
    const guarded = orderOriginal === null ? update.is('promotion_order_date', null) : update.eq('promotion_order_date', orderOriginal)
    const { data: moved, error: orderError } = await guarded.select('employee_id').maybeSingle()
    if (orderError) {
      console.error('[supervisor-profile] could not save the promotion order date', { employeeId, error: orderError })
      orderRefusal = ORDER_DATE_SAVE_FAILED
    } else if (!moved) orderRefusal = ORDER_DATE_CHANGED
    else dateResult = { ...dateResult, orderDateBaseline: orderDate }
  }

  // Free-form training list — delete-then-insert per submit. Skips
  // rows with an empty name.
  const names = formData.getAll('training_names').map(String)
  const dates = formData.getAll('training_dates').map(String)
  const trainingRows = names
    .map((name, i) => ({
      employee_id: employeeId,
      name: name.trim(),
      completed_date: dates[i]?.trim() || null,
      sort_order: i + 1,
      created_by: user?.id ?? null,
    }))
    .filter((r) => r.name.length > 0)

  const { error: delErr } = await (supabase as any)
    .from('employee_training_entries')
    .delete()
    .eq('employee_id', employeeId)
  if (delErr) return { error: TRAINING_SAVE_FAILED, ...licenseResult, ...dateResult }
  if (trainingRows.length > 0) {
    const { error: trnErr } = await (supabase as any)
      .from('employee_training_entries')
      .insert(trainingRows)
    if (trnErr) return { error: TRAINING_SAVE_FAILED, ...licenseResult, ...dateResult }
  }

  revalidatePath(`/dashboard/admin/human-resources/employees/${employeeId}`)
  if (orderRefusal) return { error: orderRefusal, ...licenseResult, ...dateResult }
  return { ok: true, ...licenseResult, ...dateResult }
}
