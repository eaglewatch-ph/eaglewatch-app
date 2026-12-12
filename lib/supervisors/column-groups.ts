// Shared between the supervisors page (server component) and the
// SupervisorColumnToggles UI (client component). Keep this module
// runtime-neutral — no React, no `'use client'`.

export type ColumnGroupKey = 'license' | 'screening' | 'allowance' | 'training'

export const COLUMN_GROUPS: { key: ColumnGroupKey; label: string; widthCols: number }[] = [
  { key: 'license',   label: 'License',   widthCols: 2 },
  { key: 'screening', label: 'Screening', widthCols: 3 },
  { key: 'allowance', label: 'Allowance', widthCols: 5 },
  // Training is now a free-form list per employee (employee_training_entries
  // table) — the column shows a count + first name; full list lives on the
  // Supervisor Profile tab.
  { key: 'training',  label: 'Training',  widthCols: 1 },
]

export function parseActiveGroups(raw: string | undefined): Set<ColumnGroupKey> {
  const out = new Set<ColumnGroupKey>()
  if (!raw) return out
  for (const v of raw.split(',').map((s) => s.trim())) {
    if (v === 'license' || v === 'screening' || v === 'allowance' || v === 'training') {
      out.add(v)
    }
  }
  return out
}
