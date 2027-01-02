// app/dashboard/admin/clients/detachments/[id]/idofs/parse-idof-form.ts
//
// Client-safe IDOF form parser, shared by the server actions
// (idofs/actions.ts) and the live before-save preview (IdofEntryForm.tsx,
// via preview.ts) so the preview can never disagree with what actually gets
// saved. Deliberately NOT a 'use server' module — a 'use server' file may
// only export async functions, and the preview needs to call this
// synchronously on every keystroke. `today` (the blank-start_date fallback)
// is a REQUIRED argument rather than a todayPHT() call: in the preview this
// runs in the browser, where reading the clock would seed start_date off the
// admin's device clock (lint:clock-render R2b). Server actions pass
// todayPHT(); the form passes its server-computed `todayStr` prop.
import { cleanAckByName } from '@/lib/idof/confirmed-by-name'

/** The three values a dated hours change rewrites, as the edit forms loaded them (`loaded_line`): updateIdof refuses a mismatch, so an old
 *  form cannot put the old end date back beside the copy. Not updated_at: the Accounting marks move it without touching these. */
export function loadedLineKey(row: { hours_per_day?: number | string | null; start_date?: string | null; end_date?: string | null }): string {
  const hours = row.hours_per_day == null ? '' : Number(row.hours_per_day)
  return `${hours}|${row.start_date ?? ''}|${row.end_date ?? ''}`
}

export function parseIdofForm(fd: FormData, detachmentId: string, today: string) {
  const num = (k: string) => Number(fd.get(k) || 0)
  // Pick a representative shift value for the legacy `shift` column. New
  // schema reads from *_ds_count / *_ns_count, but `shift` is still NOT NULL
  // on existing rows — fall back to whichever side has counts.
  const dsTotal = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun']
    .reduce((acc, d) => acc + num(`${d}_ds_count`), 0)
  const nsTotal = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun']
    .reduce((acc, d) => acc + num(`${d}_ns_count`), 0)
  const legacyShift: 'day' | 'night' = nsTotal > 0 && dsTotal === 0 ? 'night' : 'day'
  const accountingConfirmedAt = (fd.get('accounting_confirmed_at') as string) || null
  return {
    detachment_id: detachmentId,
    post_assignment: ((fd.get('post_assignment') as string) || 'General').trim(),
    request_type: fd.get('request_type') as 'increase' | 'decrease',
    shift: legacyShift,
    post_type: fd.get('post_type') as 'permanent' | 'temporary',
    request_date: (fd.get('request_date') as string)?.trim() || null,
    start_date: (fd.get('start_date') as string)?.trim() || today,
    end_date: (fd.get('end_date') as string)?.trim() || null,
    hours_per_day: Number(fd.get('hours_per_day') || 12),
    idof_number: (fd.get('idof_number') as string)?.trim() || null,
    idof_type: ((fd.get('idof_type') as string)?.trim() || null) as
      'text' | 'viber' | 'email' | 'logbook' | 'form' | null,
    remarks: (fd.get('remarks') as string)?.trim() || null,
    // Per-shift day-of-week counts (canonical going forward).
    mon_ds_count: num('mon_ds_count'), tue_ds_count: num('tue_ds_count'),
    wed_ds_count: num('wed_ds_count'), thu_ds_count: num('thu_ds_count'),
    fri_ds_count: num('fri_ds_count'), sat_ds_count: num('sat_ds_count'),
    sun_ds_count: num('sun_ds_count'),
    mon_ns_count: num('mon_ns_count'), tue_ns_count: num('tue_ns_count'),
    wed_ns_count: num('wed_ns_count'), thu_ns_count: num('thu_ns_count'),
    fri_ns_count: num('fri_ns_count'), sat_ns_count: num('sat_ns_count'),
    sun_ns_count: num('sun_ns_count'),
    // Old single-shift columns kept in sync with the active side so
    // any consumers still reading them keep working until the
    // post-deprecation cleanup migration runs.
    mon_count: legacyShift === 'day' ? num('mon_ds_count') : num('mon_ns_count'),
    tue_count: legacyShift === 'day' ? num('tue_ds_count') : num('tue_ns_count'),
    wed_count: legacyShift === 'day' ? num('wed_ds_count') : num('wed_ns_count'),
    thu_count: legacyShift === 'day' ? num('thu_ds_count') : num('thu_ns_count'),
    fri_count: legacyShift === 'day' ? num('fri_ds_count') : num('fri_ns_count'),
    sat_count: legacyShift === 'day' ? num('sat_ds_count') : num('sat_ns_count'),
    sun_count: legacyShift === 'day' ? num('sun_ds_count') : num('sun_ns_count'),
    // Paper trail (PR2 Task 13) — who reported/received the IDOF and when
    // accounting was looped in. import_source / synthetic_end_date are
    // importer-owned and deliberately NOT written here (leaving them out of
    // an UPDATE payload preserves whatever the importer set).
    reported_by: (fd.get('reported_by') as string)?.trim() || null,
    reported_by_employee_id: (fd.get('reported_by_employee_id') as string) || null,
    reported_date: (fd.get('reported_date') as string) || null,
    received_by: (fd.get('received_by') as string)?.trim() || null,
    received_date: (fd.get('received_date') as string) || null,
    accounting_informed_at: (fd.get('accounting_informed_at') as string) || null,
    accounting_confirmed_at: accountingConfirmedAt,
    // Free-text name of whoever at Accounting acknowledged it: trimmed, blank -> null, and never kept without the date
    // (clearing the date clears the name). Length is checked by validateIdof, which sees this untruncated value.
    accounting_confirmed_by_name: accountingConfirmedAt ? cleanAckByName(fd.get('accounting_confirmed_by_name')) : null,
  }
}

/** The "close this store automatically when this line ends?" radio: 'yes' | 'no', or null when absent (= leave the stored answer alone).
 *  It is NOT a row column: it travels as save_idof_entry's p_answer. Whether it applies (temporary + end date) is decided by the RPC. */
export function parseAutoCloseAnswer(fd: FormData): 'yes' | 'no' | null {
  const v = fd.get('auto_close_when_ended')
  return v === 'yes' || v === 'no' ? v : null
}
