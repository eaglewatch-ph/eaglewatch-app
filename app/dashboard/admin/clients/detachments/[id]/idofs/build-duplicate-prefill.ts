// app/dashboard/admin/clients/detachments/[id]/idofs/build-duplicate-prefill.ts
//
// "Duplicate" opens an UNSAVED, prefilled create form (idofs/new?duplicate=<idofId>); nothing is inserted until the admin saves, and Save goes
// through createIdof -> save_idof_entry, so a qualifying copy cannot be committed without its "close automatically?" answer.
// The copy is a NEW line: it carries the source's headcount / dates / paperwork but none of its identity, report ownership, flag, Accounting state
// (it needs its own notice and confirmation, #1707) or automatic-closing answer and attribution.

import type { IdofEntry } from '@/types/master-lists'

const NOT_COPIED = [
  'id', 'created_at', 'created_by', 'updated_at', 'detachment_id', 'augmentation_report_id', 'flag_missing_data_reason',
  'accounting_informed_at', 'accounting_informed_by', 'accounting_confirmed_at', 'accounting_confirmed_by_name',
  'auto_close_when_ended', 'auto_close_answered_by', 'auto_close_answered_at', 'import_source', 'synthetic_end_date',
] as const

/** null = the source is owned by an approved augmentation report and cannot be duplicated. */
export function buildDuplicatePrefill(src: Record<string, unknown>, today: string): Partial<IdofEntry> | null {
  if (src.augmentation_report_id) return null
  const copy: Record<string, unknown> = { ...src }
  for (const k of NOT_COPIED) delete copy[k]
  copy.request_date = today
  return copy as Partial<IdofEntry>
}
