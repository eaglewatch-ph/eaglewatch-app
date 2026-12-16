// app/dashboard/admin/deployment/expiring-files/overview/due-by-month-links.ts
//
// Every link out of a "Renewals due by month" cell, as pure functions. THE RULE: a link opens a records list whose row count equals the
// number on the cell it came from. The calendar (doc201_due_by_month) counts:
//   - the eight record documents (NOT the licence) with no renewal in review (pending_renewal_id IS NULL), for active staff;
//   - Overdue = expiry strictly before today (PHT), unbounded below; a month = today.. month end, so for the CURRENT month the part
//     already lapsed is Overdue, not in the month.
// so the destination carries `docs=` (the linked documents), `pending=0`, and for the current month `from=<today>` ("rest of the month").
//
// LESC (the security licence) is NEVER in the records links. The calendar counts employees.license_expiry_date (minus guards with a licence
// renewal in review); the records list counts `security_license` RECORD rows, which a guard whose licence came in through the import /
// profile field does not have, so a records link that included the licence could open a list of a different size. The licence opens the
// LICENCES tab instead (`monthLicenceHref` / `overdueLicenceHref`): doc201_licence_due_rows applies the calendar's licence predicate
// verbatim (pgTAP proves count parity for every month and Overdue), with the same bounds as the calendar (a month = today.. month end for
// the current month, Overdue = strictly before today) and renewals in review left out. The month TOTAL link still covers the record
// documents only (one URL cannot open two lists); the licence is its own "Licence: N ->" link beside it. In the License-only view the
// cell total itself links to the licence list.
// The Overview's Expiring soon chips and headline tiles follow the same rule: their licence count (loadExpiringStrip: today..today + n,
// inclusive, status not permanently out, renewals in review KEPT) is `expiringLicenceHref(n)`, the same predicate as the list with
// `pending=1`; the Expired documents tile's licence count (doc201_expired_history, current month: before today, renewals in review left
// out) is the calendar's `overdueLicenceHref()`.
import { DOC201_LESC_KEY, type Doc201GridKey } from '@/lib/doc201/expiry'
import { dueByMonthKeys, type DueByMonthView } from './due-by-month-view'

const RECORDS = '?tab=records'
const LICENCES = '?tab=licences'

/** The documents of a view that a link can reproduce: everything except the licence. */
export function linkedKeys(view: DueByMonthView): Doc201GridKey[] {
  return dueByMonthKeys(view).filter((k) => k !== DOC201_LESC_KEY)
}

export function isCurrentMonth(month: string, today: string): boolean {
  return month === today.slice(0, 7)
}

/** The calendar's current-month cell holds only what is still ahead (today on). */
function fromParam(month: string, today: string): string {
  return isCurrentMonth(month, today) ? `&from=${today}` : ''
}

/** A month cell's total -> its records (the linked documents only). Null when the view has no linkable document (License only). */
export function monthRecordsHref(month: string, today: string, keys: readonly Doc201GridKey[]): string | null {
  if (keys.length === 0) return null
  return `${RECORDS}&month=${month}${fromParam(month, today)}&docs=${keys.join(',')}&pending=0`
}

/** A month cell's licence count -> the Licences tab (same bounds as the calendar; the current month starts today). */
export function monthLicenceHref(month: string, today: string): string {
  return `${LICENCES}&month=${month}${fromParam(month, today)}&pending=0`
}

/** The Overdue cell's licence count -> every expired licence (strictly before today), renewals in review left out. */
export function overdueLicenceHref(): string {
  return `${LICENCES}&window=expired&pending=0`
}

/** An Expiring soon window (≤7/14/30 days) licence count -> the Licences tab on that window. today..today + n inclusive, and renewals in review
 *  KEPT (`pending=1`): the strip's licence read leaves none out, unlike the calendar's. */
export function expiringLicenceHref(windowDays: number): string {
  return `${LICENCES}&window=${windowDays}&pending=1`
}

/** One document's line in a month cell -> its records (same bounds). */
export function monthTypeRecordsHref(month: string, today: string, typeId: string): string {
  return `${RECORDS}&month=${month}${fromParam(month, today)}&type=${typeId}&pending=0`
}

/** The Overdue cell -> everything expired before today, for the linked documents, with no renewal in review. */
export function overdueRecordsHref(keys: readonly Doc201GridKey[]): string | null {
  if (keys.length === 0) return null
  return `${RECORDS}&window=expired&docs=${keys.join(',')}&pending=0`
}

/** An Expiring soon window (≤7/14/30 days) -> its records, for the linked documents only (the strip's non-licence figure counts just these, so an
 *  unfiltered list would add security_license rows and other types). No `pending=0`: the strip keeps renewals in review. Shared by the strip's
 *  total chips and the "Expiring in 30 days" headline tile, so the two can never open different lists. */
export function expiringRecordsHref(windowDays: number, keys: readonly Doc201GridKey[] = linkedKeys('all')): string {
  return keys.length === 0 ? `${RECORDS}&window=${windowDays}` : `${RECORDS}&window=${windowDays}&docs=${keys.join(',')}`
}

/** "rest of Nov" for the current month's cell (what the link and the number cover), else null. */
export function restOfMonthLabel(month: string, today: string, monthShort: string): string | null {
  return isCurrentMonth(month, today) ? `rest of ${monthShort}` : null
}

/**
 * The calendar counts only guards WITH a licence date, so a guard with none is on no cell. This opens the Licences tab on the "No licence date"
 * window (active guards with no date; renewals in review left out, like the calendar's own links), so the missing ones are one click from the
 * calendar. The figure beside it is `loadNoDateCount` under the same filter (`NO_DATE_COUNT_PARAMS`), so the number equals the list's size.
 */
export function noDateLicenceHref(): string {
  return `${LICENCES}&window=nodate&pending=0`
}

/** The URL params `noDateLicenceHref` opens: what the Overview's count must be read with (loadNoDateCount(admin, today, parseLicenceListParams(this, today), { all: true })). */
export const NO_DATE_COUNT_PARAMS: Readonly<Record<string, string>> = { window: 'nodate', pending: '0' }

/** "N with no licence date", or null when there is nothing to show (unknown count, or none). */
export function noDateLicenceLabel(count: number | null): string | null {
  if (count == null || count <= 0) return null
  return `${count} guard${count === 1 ? '' : 's'} with no licence date`
}
