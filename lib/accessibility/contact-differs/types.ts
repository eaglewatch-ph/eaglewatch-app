// lib/accessibility/contact-differs/types.ts
//
// Shapes and wording of the "Contact number differs from old site" list (SQL: accessibility_contact_differs_list). Pure: no server imports, so the panel (client),
// the loader (server) and vitest all use it. The raw row is snake_case; a code is never shown to a user.

export type ContactSource = 'guard' | 'account_link' | 'other'

export type ContactDiffRowRaw = {
  code: string
  total_count: number | null
  employee_id: string | null
  guard_name: string | null
  guard_code: string | null
  detachment_name: string | null
  app_number: string | null
  app_source: string | null
  app_source_at: string | null
  old_site_number: string | null
  old_site_export_day: string | null
  will_keep: boolean | null
}

export type ContactDiffRow = {
  employeeId: string
  guardName: string | null
  guardCode: string | null
  detachmentName: string | null
  appNumber: string
  source: ContactSource
  sourceAt: string | null
  oldSiteNumber: string
  /** YYYY-MM-DD, the day the old site's sheet was exported. */
  exportDay: string
  /** The next import keeps the number on file (it was confirmed after the old site's value was first seen). */
  willKeep: boolean
}

export const CONTACT_SOURCE_LABELS: Record<ContactSource, string> = {
  guard: 'Last confirmed by the guard',
  account_link: 'Set when the account was linked',
  other: 'Other (HR edit or import)',
}

const SOURCES: readonly string[] = ['guard', 'account_link', 'other']

/** One raw row to a row of the list; null when it lacks what the list needs (never a half-row). */
export function mapContactDiffRow(r: ContactDiffRowRaw): ContactDiffRow | null {
  if (r.code !== 'ok' || !r.employee_id || r.app_number === null || r.old_site_number === null || !r.old_site_export_day) return null
  return {
    employeeId: r.employee_id,
    guardName: r.guard_name,
    guardCode: r.guard_code,
    detachmentName: r.detachment_name,
    appNumber: r.app_number,
    source: r.app_source !== null && SOURCES.includes(r.app_source) ? (r.app_source as ContactSource) : 'other',
    sourceAt: r.app_source_at,
    oldSiteNumber: r.old_site_number,
    exportDay: r.old_site_export_day,
    willKeep: r.will_keep === true,
  }
}
