// lib/idof/no-form-on-file.ts
// "No form on file" (issue #2606): an IDOF ledger line with no IDOF number AND no attachment (idof_entries.attachment_url, the
// legacy single file, or photo_urls, the uploaded scans/screenshots). The 26 May 2026 seed lines are of this kind (so can be a manual blank entry); the badge
// lets an admin confirm or end them. A line materialized from an approved augmentation report is excluded: the report is its
// source. Pure: reads columns the list already loads with select('*'), so it costs no query.
export const NO_FORM_ON_FILE_TITLE = 'No IDOF number and no form attached; confirm it or end it.'

export function hasNoFormOnFile(row: {
  idof_number: string | null
  attachment_url: string | null
  photo_urls?: string[] | null
  augmentation_report_id?: string | null
}): boolean {
  if (row.augmentation_report_id) return false
  if (row.idof_number?.trim()) return false
  if (row.attachment_url?.trim()) return false
  if ((row.photo_urls ?? []).some((u) => u.trim())) return false
  return true
}
