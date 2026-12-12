// app/dashboard/admin/deployment/guard-movement/export-columns.ts
//
// Client-safe exports for the Guard Movement CSV export (Task 20).
// NO server imports — this module is safe to import from 'use client' code.
// The actual data loader (export-loader.ts) imports this file for the type
// and column definitions, then adds the server-side DB call on top.

import type { ColumnDef } from '@/lib/dashboard/csv-export'

// ── Export row type ──────────────────────────────────────────────────────────
// Flat shape — guard / detachment resolved to plain strings by the loader.

export type GuardMovementExportRow = {
  guard_code:       string
  guard_name:       string
  movement_type:    string
  detachment:       string
  status:           string
  effective_date:   string
  expected_return:  string
  notes:            string
  filed_at:         string
  reviewed_at:      string
  ao_control_no:    string
  /** One-line summary of the stored training_warning snapshot (see
   *  lib/movements/training-warning.ts:trainingWarningSummary), empty when
   *  the movement has no training gap on file. */
  training_warning: string
}

// ── Column definitions (string field keys — serializable across RSC boundary) ─

export const exportColumns: ColumnDef<GuardMovementExportRow>[] = [
  { label: 'Guard Code',      field: 'guard_code' },
  { label: 'Guard',           field: 'guard_name' },
  { label: 'Movement Type',   field: 'movement_type' },
  { label: 'Detachment',      field: 'detachment' },
  { label: 'Status',          field: 'status' },
  { label: 'Effective Date',  field: 'effective_date' },
  { label: 'Expected Return', field: 'expected_return' },
  { label: 'Notes',           field: 'notes' },
  { label: 'Filed At',        field: 'filed_at' },
  { label: 'Reviewed At',     field: 'reviewed_at' },
  { label: 'AO Control No',   field: 'ao_control_no' },
  { label: 'Training Gap',    field: 'training_warning' },
]

export const exportFilename = 'guard-movements'
