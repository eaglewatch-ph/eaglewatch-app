// app/dashboard/admin/clients/detachments/[id]/idofs/build-paperwork-prefill.ts
//
// "Save and add another" (createIdof intent=add_another → new/page.tsx?fromIdof=<id>):
// the next form starts from the PAPER TRAIL of the entry just saved — the same
// IDOF slip usually authorizes several posts — and nothing else. Post, shift,
// post type, request type, the day-by-day counts and start/end dates are the
// per-line part and stay blank/default. The accounting dates are per-line too:
// every saved line gets its own accounting notice (which stamps a blank informed
// date) and Accounting confirms each line separately, so they are NOT carried.
// Pure: no I/O, so it is trivially testable.
//
// photo_urls are shared by reference: duplicateIdof copies them too (and, like
// this prefill, starts the copy with blank accounting state), and deleting an entry does not remove its storage objects.
import type { IdofEntry } from '@/types/master-lists'

/** The columns the add-another prefill reads (the page selects exactly these). */
export const PAPERWORK_PREFILL_COLUMNS =
  'id, request_date, idof_number, idof_type, reported_by, reported_by_employee_id, reported_date, ' +
  'received_by, received_date, remarks, photo_urls'

export type PaperworkPrefill = Pick<
  IdofEntry,
  | 'request_date' | 'idof_number' | 'idof_type'
  | 'reported_by' | 'reported_by_employee_id' | 'reported_date'
  | 'received_by' | 'received_date'
  | 'remarks' | 'photo_urls'
>

/** The `defaultValues` for IdofEntryForm carrying ONLY the paperwork of `row`. */
export function buildPaperworkPrefill(row: Partial<IdofEntry>): PaperworkPrefill {
  return {
    request_date: row.request_date ?? null,
    idof_number: row.idof_number ?? null,
    idof_type: row.idof_type ?? null,
    reported_by: row.reported_by ?? null,
    reported_by_employee_id: row.reported_by_employee_id ?? null,
    reported_date: row.reported_date ?? null,
    received_by: row.received_by ?? null,
    received_date: row.received_date ?? null,
    remarks: row.remarks ?? null,
    photo_urls: Array.isArray(row.photo_urls) ? [...row.photo_urls] : [],
  }
}
