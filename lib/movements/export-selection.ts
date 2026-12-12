// lib/movements/export-selection.ts
//
// Server-only: the Guard Movements queue CSV export, "all matching" the queue's current filter. Rows come from
// `readGmExportRows` (lib/movements/resolve-selection.ts), the SAME filter path "select all matching" uses, so the
// download and a bulk action agree on which movements match. This module adds the guard code (the view carries the
// guard's name but not its code) and maps each row to the export columns.

import 'server-only'

import type { GuardMovementExportRow } from '@/app/dashboard/admin/deployment/guard-movement/export-columns'
import { readGmExportRows, type GmExportViewRow } from '@/lib/movements/resolve-selection'
import { trainingWarningSummary } from '@/lib/movements/training-warning'
import { selectAllInChunks } from '@/lib/supabase/chunked-in'

export type GmExportResult = { rows: GuardMovementExportRow[]; truncated: boolean }

export function toGmExportRow(r: GmExportViewRow, guardCode: string): GuardMovementExportRow {
  return {
    guard_code: guardCode,
    guard_name: r.guard_full_name ?? '—',
    movement_type: r.movement_type ?? '',
    detachment: r.detachment_name ?? '—',
    status: r.review_status ?? '',
    effective_date: r.effective_date ?? '',
    expected_return: r.expected_return ?? '',
    notes: r.notes ?? '',
    filed_at: r.created_at ?? '',
    reviewed_at: r.reviewed_at ?? '',
    ao_control_no: r.ao_control_no ?? '',
    training_warning: r.training_warning ? trainingWarningSummary(r.training_warning) : '',
  }
}

/** Throws on a malformed filter or any failed read; never returns a short list. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function loadGmMatchingForExport(supabase: any, filter: unknown): Promise<GmExportResult> {
  const { rows, truncated } = await readGmExportRows(supabase, filter)
  const guardIds = Array.from(new Set(rows.map((r) => r.guard_id).filter((id): id is string => !!id)))
  const guards = await selectAllInChunks<{ id: string; guard_code: string | null }>(guardIds, (chunk) =>
    supabase.from('employees').select('id, guard_code').in('id', chunk),
  )
  const codeById = new Map(guards.map((g) => [g.id, g.guard_code ?? '']))
  return {
    rows: rows.map((r) => toGmExportRow(r, (r.guard_id && codeById.get(r.guard_id)) || '')),
    truncated,
  }
}
