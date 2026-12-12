// app/dashboard/admin/deployment/guard-request/export-columns.ts
//
// Client-safe exports for the Guard Request CSV export (Task 20).
// NO server imports — this module is safe to import from 'use client' code.
// The actual data loader (export-loader.ts) imports this file for the type
// and column definitions, then adds the server-side DB call on top.

import type { ColumnDef } from '@/lib/dashboard/csv-export'

// ── Export row type ──────────────────────────────────────────────────────────
// Flat shape — guard / detachment resolved to plain strings by the loader.

export type GuardRequestExportRow = {
  guard_code:    string
  guard_name:    string
  request_type:  string
  detachment:    string
  status:        string
  start_date:    string
  end_date:      string
  reason:        string
  admin_note:    string
  filed_at:      string
  created_at:    string
}

// ── Column definitions (string field keys — serializable across RSC boundary) ─

export const exportColumns: ColumnDef<GuardRequestExportRow>[] = [
  { label: 'Guard Code',    field: 'guard_code' },
  { label: 'Guard',         field: 'guard_name' },
  { label: 'Request Type',  field: 'request_type' },
  { label: 'Detachment',    field: 'detachment' },
  { label: 'Status',        field: 'status' },
  { label: 'Start Date',    field: 'start_date' },
  { label: 'End Date',      field: 'end_date' },
  { label: 'Reason',        field: 'reason' },
  { label: 'Admin Note',    field: 'admin_note' },
  { label: 'Filed At',      field: 'filed_at' },
  { label: 'Created At',    field: 'created_at' },
]

export const exportFilename = 'guard-requests'
