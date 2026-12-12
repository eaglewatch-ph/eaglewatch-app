import { IMPORT_FIELDS, COMPARE_ONLY_FIELDS } from './fields'

const STATUS_LABELS: Record<string, string> = {
  missing_from_sheet: 'Operational in the app, missing from the sheet',
  row_gone: 'Paired sheet row no longer in the sheet',
  app_terminated: 'Terminated in the app, still live in the sheet',
  sheet_terminated: 'Terminated in the sheet, still active in the app',
}

/** Plain-words name of a difference's field (spec fields use the import labels; headcount cells read as they are, "Tue NS"). */
export function differenceLabel(kind: string, field: string): string {
  if (kind === 'status') return STATUS_LABELS[field] ?? field
  if (kind === 'spec') return IMPORT_FIELDS.find((f) => f.field === field)?.label ?? COMPARE_ONLY_FIELDS.find((f) => f.field === field)?.label ?? field
  return field
}
