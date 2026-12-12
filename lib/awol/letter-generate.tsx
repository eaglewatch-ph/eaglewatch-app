// lib/awol/letter-generate.tsx
import 'server-only'
import { renderToBuffer } from '@react-pdf/renderer'
import React from 'react'
import { createAdminClient } from '@/lib/supabase/admin'
import { userFacingDbError } from '@/lib/supabase/user-facing-error'
import { getAwolSettings } from '@/lib/awol/settings'
import { AwolLetterPdf, type AwolLetterData } from '@/lib/awol/letter-template'
import { todayPHT, formatDatePHT } from '@/lib/datetime/pht'
import { addressCompleteness, buildAddress, type AwolAddress } from '@/lib/awol/address-complete'

export type GenerateLetterResult =
  | { ok: true; pdfPath: string; addressSnapshot: string }
  | { ok: false; error: string; partialAddress?: boolean }

/** Pure address-resolution decision, extracted so it's testable without a
 *  Supabase mock. Two paths:
 *  - `useStored=true`: the notice's `address_snapshot` is authoritative
 *    (validated when it was first stored) — hard-fail if it's missing, don't
 *    silently fall back to the live (possibly-since-changed) address.
 *  - `useStored=false` (fresh generation): three tiers based on
 *    `addressCompleteness(...)`:
 *    1. Complete (street + city, i.e. `mailable`) — generates normally.
 *    2. Partial (at least one of the 4 fields non-blank, but not
 *       `mailable`) — hard-fails by default (`partialAddress: true`, so
 *       callers can offer a "generate anyway" override); succeeds using the
 *       partial join when `allowPartialAddress` is true. Guards in informal
 *       settlement areas often have addresses that look incomplete but are
 *       real, so this is an override, not a block.
 *    3. Blank (all 4 fields empty) — hard-fails always, even with
 *       `allowPartialAddress` — there is nothing to print. */
export function resolveLetterAddress(
  employee: AwolAddress & { id: string; guard_code?: string | null; full_name?: string | null },
  addressSnapshot: string | null,
  useStored: boolean,
  allowPartialAddress = false,
): { ok: true; address: string } | { ok: false; error: string; partialAddress?: true } {
  if (useStored) {
    if (!addressSnapshot || addressSnapshot.trim() === '') {
      return {
        ok: false,
        error: 'No stored address snapshot for this notice — fix the address and re-run Generate from the Weekly Batch tab.',
      }
    }
    return { ok: true, address: addressSnapshot }
  }

  const address = buildAddress(employee)
  const who = employee.guard_code || employee.full_name || employee.id

  if (address.trim() === '') {
    return {
      ok: false,
      error: `No mailing address on file for ${who} — add at least a partial address before a letter can be generated.`,
    }
  }

  const { mailable } = addressCompleteness(employee)
  if (!mailable) {
    if (allowPartialAddress) {
      return { ok: true, address }
    }
    return {
      ok: false,
      error: `Partial mailing address for ${who} — street and city not both present. Confirm to generate anyway using the address on file, or fix the address first.`,
      partialAddress: true,
    }
  }
  return { ok: true, address }
}

export async function generateAndStoreLetter(input: {
  noticeId: string    // awol_notices.id — must already exist
  batchId: string
  /** When true and the notice already has address_snapshot, render from the
   *  stored snapshot instead of live employee data, and skip overwriting it.
   *  Default false — batch-generate path is byte-for-byte unchanged. */
  useStoredAddressSnapshot?: boolean
  /** When true, a "partial" (non-mailable but not fully blank) live address is
   *  allowed to generate — the officer has confirmed it's real. Default false
   *  (partial addresses are skipped with a warning). Ignored on the
   *  `useStoredAddressSnapshot` path. */
  allowPartialAddress?: boolean
  /** Re-mail rider mode (PR8): render with the LIVE (corrected) address and
   *  write pdf_path + address_snapshot to the awol_notice_remails row instead
   *  of the notice — the original mailing's artifacts stay untouched.
   *  Mutually exclusive with useStoredAddressSnapshot. */
  remailId?: string
}): Promise<GenerateLetterResult> {
  if (input.remailId && input.useStoredAddressSnapshot) {
    return { ok: false, error: 'Rider generation always uses the live address.' }
  }

  const sb: any = createAdminClient()

  // 1. Load notice + case + employee
  const { data: notice } = await sb
    .from('awol_notices')
    // Quoted parts, not one backtick template: the `employees` embed is NESTED
    // inside awol_cases, so it cannot lead the select, and the `pii-read`
    // marker has to be a REAL JS comment on the line directly above it. Inside
    // a template literal `//` is not a comment — postgrest-js would ship the
    // marker text as part of the column list and PostgREST would reject it.
    .select(
      'id, sequence, case_id, pdf_path, address_snapshot,' +
      'awol_cases(' +
        'id, reason, reason_clause, last_duty_date, ao_control_no, detachment_id,' +
        'current_notice_sequence,' +
        'awol_notices(sequence, date_sent),' +
        // pii-read: service-role — both callers are AWOL server actions gated by requireAdminSectionEdit('deployment')
        'employees(' +
          'id, full_name, guard_code,' +
          'address_street, address_barangay, address_city, address_postal_code,' +
          'detachments!detachment_id(name)' +
        ')' +
      ')',
    )
    .eq('id', input.noticeId)
    .maybeSingle()

  if (!notice) return { ok: false, error: 'Notice not found' }

  const c = notice.awol_cases
  if (!c) return { ok: false, error: 'Case not found' }
  const e = c.employees
  if (!e) return { ok: false, error: 'Employee not found' }

  // 2. Completeness gate
  if (!c.last_duty_date) return { ok: false, error: `Missing last_duty_date on case ${c.id}` }
  if (!c.detachment_id)  return { ok: false, error: `Missing detachment on case ${c.id}` }

  // 3. Build address — use stored snapshot for reprints, live data for new generations.
  // Hard-fail (do not silently fall back to the live address) when the caller asked
  // for the stored snapshot but the notice doesn't have one.
  const useStored = input.remailId ? false : !!input.useStoredAddressSnapshot
  const addressResult = resolveLetterAddress(
    e,
    notice.address_snapshot as string | null,
    useStored,
    !!input.allowPartialAddress,
  )
  if (!addressResult.ok) return { ok: false, error: addressResult.error, partialAddress: addressResult.partialAddress }
  const address = addressResult.address

  // 4. Load settings (signatories)
  // A letter must never print with blank signatories: a failed settings read fails the generate instead.
  let settings: Awaited<ReturnType<typeof getAwolSettings>>
  try {
    settings = await getAwolSettings()
  } catch (e) {
    console.error('[awol] letter settings read', { error: e })
    return { ok: false, error: 'Couldn\'t read the letter settings (officer and manager names), so no letter was made. Try again.' }
  }

  // 5. Compute prior letters (notices already sent, NOT this one) — carry the
  //    real sequence so the "1st/2nd/3rd Letter :" labels can't be mis-indexed.
  const seq: 1|2|3|4 = notice.sequence as 1|2|3|4
  const priorLetters = (c.awol_notices ?? [])
    .filter((n: any) => n.date_sent && n.sequence < seq)
    .map((n: any) => ({ sequence: n.sequence as number, date: formatDatePHT(n.date_sent) }))

  // 6. Get batch week_of for the letter date
  const { data: batch } = await sb
    .from('awol_batches').select('week_of').eq('id', input.batchId).maybeSingle()
  const letterDate: string = batch?.week_of ?? todayPHT()

  const letterData: AwolLetterData = {
    date: letterDate,
    guardName: e.full_name,
    address,
    lastDutyDate: formatDatePHT(c.last_duty_date),
    detachmentName: e.detachments?.name ?? '(Unknown Detachment)',
    reason: c.reason as AwolLetterData['reason'],
    reasonClause: c.reason_clause ?? null,
    sequence: seq,
    priorLetters,
    aoControlNo: c.ao_control_no ?? null,
    signatories: {
      deploymentOfficerName:  settings.deploymentOfficerName,
      deploymentOfficerTitle: settings.deploymentOfficerTitle,
      deploymentManagerName:  settings.deploymentManagerName,
      deploymentManagerTitle: settings.deploymentManagerTitle,
      hrManagerName:          settings.hrManagerName,
      hrManagerTitle:         settings.hrManagerTitle,
    },
  }

  // 7. Render to buffer
  let buffer: Buffer
  try {
    buffer = await renderToBuffer(<AwolLetterPdf data={letterData} />)
  } catch (err: any) {
    console.error('[awol-letter] pdf render failed', { noticeId: input.noticeId, error: err })
    return { ok: false, error: userFacingDbError(err, 'Could not render the letter PDF. Please try again.') }
  }

  // 8. Upload to awol-letters bucket
  const pdfPath = input.remailId
    ? `${input.batchId}/${c.id}/${seq}-r${input.remailId.slice(0, 8)}.pdf`
    : `${input.batchId}/${c.id}/${seq}.pdf`
  const { error: uploadErr } = await sb.storage
    .from('awol-letters')
    .upload(pdfPath, buffer, { contentType: 'application/pdf', upsert: true })
  if (uploadErr) {
    console.error('[awol-letter] storage upload failed', { noticeId: input.noticeId, error: uploadErr })
    return { ok: false, error: userFacingDbError(uploadErr, 'Could not save the letter PDF. Please try again.') }
  }

  // 9a. Rider mode: write pdf_path + address_snapshot to the sidecar
  // awol_notice_remails row and leave the original notice untouched.
  if (input.remailId) {
    // TOCTOU guard: the sidecar row can be cancelled (deleted) or already
    // stamped remailed_at by a concurrent approve while this render was in
    // flight. .is('remailed_at', null) + .select('id') tell the cases apart:
    // an error is real; 0 rows back means the sidecar is gone/done — the PDF
    // was already uploaded to storage above, but that orphaned object is
    // acceptable (a re-queue's upsert reuses the path) — do not try to delete it.
    const { data: remailUpdated, error: remailErr } = await sb.from('awol_notice_remails')
      .update({ pdf_path: pdfPath, address_snapshot: address, updated_at: new Date().toISOString() })
      .eq('id', input.remailId)
      .is('remailed_at', null)
      .select('id')
    if (remailErr) {
      console.error('[awol-letter] remail update failed', { noticeId: input.noticeId, error: remailErr })
      return { ok: false, error: userFacingDbError(remailErr, 'Could not attach the letter to the re-mail. Please try again.') }
    }
    if (!remailUpdated || remailUpdated.length === 0) {
      return { ok: false, error: 'Re-mail was cancelled before the letter could be generated.' }
    }
    return { ok: true, pdfPath, addressSnapshot: address }
  }

  // 9b. Write pdf_path back onto the notice.
  // For reprints (useStored=true): skip overwriting address_snapshot — preserve the
  // original snapshot so the letter address stays stable across regenerations.
  // For new generations: write both pdf_path + address_snapshot as before.
  const updatePayload = useStored
    ? { pdf_path: pdfPath }
    : { pdf_path: pdfPath, address_snapshot: address }
  const { error: updateErr } = await sb.from('awol_notices')
    .update(updatePayload)
    .eq('id', input.noticeId)
  if (updateErr) {
    console.error('[awol-letter] notice update failed', { noticeId: input.noticeId, error: updateErr })
    return { ok: false, error: userFacingDbError(updateErr, 'Could not attach the letter to the notice. Please try again.') }
  }

  return { ok: true, pdfPath, addressSnapshot: address }
}
