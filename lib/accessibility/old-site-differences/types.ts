// lib/accessibility/old-site-differences/types.ts
//
// Shapes and wording of the "Old site differences" list (SQL: accessibility_old_site_differences_list): one row per guard and differing field. Pure: no server imports, so the
// panel (client), the loader (server) and vitest all use it. The raw row is snake_case; a code is never shown to a user.

export type OldSiteField = 'contact' | 'civil_status' | 'address'
/** The fields a "use old site's value" write exists for. Address is show-only: the app's address is the newer one, HR fixes the old site. */
export type WritableOldSiteField = Exclude<OldSiteField, 'address'>
export type OldSiteSource = 'guard' | 'account_link' | 'other'

export type OldSiteDiffRowRaw = {
  code: string
  total_count: number | null
  employee_id: string | null
  guard_name: string | null
  guard_code: string | null
  detachment_name: string | null
  field: string | null
  app_value: string | null
  app_source: string | null
  app_source_at: string | null
  old_site_value: string | null
  old_site_export_day: string | null
  will_keep: boolean | null
  /** The size of each field's WHOLE list (not the filtered one), on every row. */
  contact_count: number | null
  civil_status_count: number | null
  address_count: number | null
}

/** How many differences each field has in the whole list: what the Field filter's tabs and the view tab show. */
export type OldSiteFieldCounts = { contact: number; civilStatus: number; address: number }

export type OldSiteDiffRow = {
  /** employeeId + field: one row per guard and field. */
  key: string
  employeeId: string
  guardName: string | null
  guardCode: string | null
  detachmentName: string | null
  field: OldSiteField
  /** The value on file ('' for an address the app holds none of). */
  appValue: string
  source: OldSiteSource
  sourceAt: string | null
  /** Exactly what a "use old site's value" write stores (street + city for an address). */
  oldSiteValue: string
  /** YYYY-MM-DD, the day the old site's sheet was exported. */
  exportDay: string
  /** The next import keeps the value on file. */
  willKeep: boolean
}

export const OLD_SITE_FIELD_LABELS: Record<OldSiteField, string> = {
  contact: 'Contact number',
  civil_status: 'Civil status',
  address: 'Address',
}

export const OLD_SITE_SOURCE_LABELS: Record<OldSiteSource, string> = {
  guard: 'Confirmed by the guard',
  account_link: 'Set when the account was linked',
  other: 'HR edit or import',
}

/** An address on file that no supervisor confirmed may be the guard's own update still waiting for its check, an HR edit or an import: the list cannot tell which, so it says so. */
const ADDRESS_UNCONFIRMED_LABEL = "Not confirmed by a supervisor (the guard's update, an HR edit or an import)"

/** The label under the app's value; an address with no supervisor-confirmed source gets the neutral wording. */
export function oldSiteSourceLabel(field: OldSiteField, source: OldSiteSource): string {
  return field === 'address' && source === 'other' ? ADDRESS_UNCONFIRMED_LABEL : OLD_SITE_SOURCE_LABELS[source]
}

const SOURCES: readonly string[] = ['guard', 'account_link', 'other']
const FIELDS: readonly string[] = ['contact', 'civil_status', 'address']

/** Only contact and civil-status rows can be written from the list. */
export function isWritableField(f: OldSiteField): f is WritableOldSiteField {
  return f !== 'address'
}

/** A value as shown: civil status is stored lower-case ("married"), shown with a capital; an empty value reads as a dash. */
export function displayOldSiteValue(field: OldSiteField, value: string): string {
  if (value.trim() === '') return '—'
  return field === 'civil_status' ? value.charAt(0).toUpperCase() + value.slice(1) : value
}

/** The per-field sizes the database put on its answer; null when a count is missing (the answer is then not trusted for the tabs). */
export function oldSiteFieldCountsOf(r: OldSiteDiffRowRaw | undefined): OldSiteFieldCounts | null {
  if (!r || typeof r.contact_count !== 'number' || typeof r.civil_status_count !== 'number' || typeof r.address_count !== 'number') return null
  return { contact: r.contact_count, civilStatus: r.civil_status_count, address: r.address_count }
}

/** One raw row to a row of the list; null when it lacks what the list needs (never a half-row) or names a field this page does not know. */
export function mapOldSiteDiffRow(r: OldSiteDiffRowRaw): OldSiteDiffRow | null {
  if (r.code !== 'ok' || !r.employee_id || r.field === null || !FIELDS.includes(r.field)) return null
  if (r.app_value === null || r.old_site_value === null || !r.old_site_export_day) return null
  const field = r.field as OldSiteField
  return {
    key: `${r.employee_id}:${field}`,
    employeeId: r.employee_id,
    guardName: r.guard_name,
    guardCode: r.guard_code,
    detachmentName: r.detachment_name,
    field,
    appValue: r.app_value,
    source: r.app_source !== null && SOURCES.includes(r.app_source) ? (r.app_source as OldSiteSource) : 'other',
    sourceAt: r.app_source_at,
    oldSiteValue: r.old_site_value,
    exportDay: r.old_site_export_day,
    willKeep: r.will_keep === true,
  }
}
