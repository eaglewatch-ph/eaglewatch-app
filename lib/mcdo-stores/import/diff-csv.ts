// Pure — render an ImportPlan as a "what changed this quarter" CSV.
// One row per affected store; unchanged rows are excluded.
import { csvCell } from '@/lib/mcdo-stores/csv'
import { IMPORT_FIELD_LABELS, type ImportPlan, type FieldChange, type CodeChange } from './types'

const HEADERS = ['store_code', 'store_name', 'bucket', 'changed_fields', 'details'] as const

const changedFields = (changes: FieldChange[], recode?: CodeChange): string =>
  [...(recode ? ['Store code'] : []), ...changes.map((c) => IMPORT_FIELD_LABELS[c.field])].join('; ')

const details = (changes: FieldChange[], recode?: CodeChange): string =>
  [
    ...(recode ? [`Store code: ${recode.from} → ${recode.to}`] : []),
    ...changes.map((c) => `${IMPORT_FIELD_LABELS[c.field]}: ${c.from ?? '—'} → ${c.to ?? '—'}`),
  ].join('; ')

export function buildDiffCsv(plan: ImportPlan): string {
  const lines: string[][] = []
  for (const r of plan.newRows) lines.push([r.row.store_code, r.row.store_name, 'new', '', ''])
  for (const r of plan.changedClean) lines.push([r.row.store_code, r.row.store_name, 'changed', changedFields(r.changes, r.recode), details(r.changes, r.recode)])
  for (const r of plan.changedConflict) lines.push([r.row.store_code, r.row.store_name, 'conflict', changedFields(r.changes, r.recode), details(r.changes, r.recode)])
  for (const r of plan.reopened) lines.push([r.row.store_code, r.row.store_name, 'reopened', changedFields(r.changes, r.recode), details(r.changes, r.recode)])
  for (const r of plan.closed) lines.push([r.store_code, r.store_name, 'closed', '', ''])

  // One row per affected COLUMN, not per store: a vanished column is a column
  // fact, and the per-store list is capped for payload size — a per-store dump
  // here would silently under-report.
  for (const c of plan.columnBlanking) {
    const label = IMPORT_FIELD_LABELS[c.field]
    lines.push([
      '', '',
      c.status === 'absent' ? 'column-missing' : 'blanked',
      label,
      c.status === 'absent'
        ? `Column absent from the file (${c.basis === 'header' ? 'no header' : 'every value blank'}) — ${c.blanked} of ${c.hadValue} stores kept their existing value`
        : `Blank for ${c.blanked} of ${c.hadValue} stores holding a value — ${plan.blanksApplied.includes(c.field) ? 'applied (cleared)' : 'not applied (value kept)'}`,
    ])
  }

  // One row per withheld TAB. These stores are not in any bucket above — they
  // were deliberately not read — so without this they vanish from the record.
  for (const s of plan.layoutSuspectSheets) {
    lines.push([
      '', '',
      'tab-skipped',
      s.sheet,
      `Columns did not line up (${s.malformed} of ${s.checked} rows had a value in the wrong column) — ${s.storeCount} stores skipped, none closed`,
    ])
  }

  const header = HEADERS.map((h) => csvCell(h)).join(',')
  const body = lines.map((cols) => cols.map((v) => csvCell(v)).join(',')).join('\n')
  return `${header}\n${body}\n`
}
