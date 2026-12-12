// Pure flattener: turns audit_log rows into per-field FieldHistoryEntry items.
// No server-only imports — safe to import in Vitest tests.

import { formatTimestampDatePHT } from '@/lib/datetime/pht'

export type FieldHistoryEntry = {
  field: string
  before: unknown
  after: unknown
  /** PHT-formatted date string, e.g. "June 24, 2026" */
  at: string
  /** Resolved actor display name; fallback chain: profile name → email → 'System' */
  byName: string
}

export type AuditChange = {
  field: string
  before: unknown
  after: unknown
}

export type AuditFlattenRow = {
  actor_id: string | null
  actor_email: string | null
  created_at: string
  metadata: {
    fields?: string[]
    changes?: AuditChange[]
  } | null
}

/**
 * Flatten a list of audit_log rows (ordered newest-first) into FieldHistoryEntry items.
 *
 * - Rows with metadata.changes → one entry per change item (preserves row order).
 * - Rows without metadata.changes (legacy / pre-D.1) → one sentinel entry with
 *   field = metadata.fields[0] ?? '—' and before/after = undefined, so the
 *   popover can still show "changed · {date}".
 *
 * @param rows     Raw audit_log rows, ordered DESC by created_at.
 * @param resolveName  Caller-supplied name resolver (receives the row, returns display name).
 */
export function flattenAuditRowsToEntries(
  rows: AuditFlattenRow[],
  resolveName: (row: AuditFlattenRow) => string,
): FieldHistoryEntry[] {
  const entries: FieldHistoryEntry[] = []
  for (const row of rows) {
    const at = formatTimestampDatePHT(row.created_at)
    const byName = resolveName(row)
    const changes = row.metadata?.changes
    if (Array.isArray(changes) && changes.length > 0) {
      for (const c of changes) {
        entries.push({ field: c.field, before: c.before, after: c.after, at, byName })
      }
    } else {
      // Legacy row: no changes array — emit a sentinel so the popover can render it.
      const field = row.metadata?.fields?.[0] ?? '—'
      entries.push({ field, before: undefined, after: undefined, at, byName })
    }
  }
  return entries
}
