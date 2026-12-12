// app/dashboard/admin/audit-log/export-metadata.ts
//
// Serializes an audit_log row's `metadata` for the CSV export, capped so one
// event with a huge details blob cannot bloat the file (or blow past the
// 32,767-character spreadsheet cell limit). A capped value ends with a visible
// marker carrying the original length, so a reader knows it was cut.

export const EXPORT_METADATA_MAX_CHARS = 4000

export function serializeExportMetadata(
  metadata: unknown,
  max: number = EXPORT_METADATA_MAX_CHARS,
): string {
  if (!metadata) return ''
  const json = JSON.stringify(metadata)
  if (json === undefined || json.length <= max) return json ?? ''
  let cut = max
  // Never split a surrogate pair (emoji and other astral characters).
  const last = json.charCodeAt(cut - 1)
  if (last >= 0xd800 && last <= 0xdbff) cut -= 1
  return `${json.slice(0, cut)}… [truncated, ${json.length} chars]`
}
