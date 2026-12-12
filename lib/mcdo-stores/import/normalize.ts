import type { NormalizedStoreRow, ParseWarning } from './types'
import { storeKey } from './types'

// Trim a raw cell; empty/whitespace → null.
export function coalesce(v: string | null | undefined): string | null {
  if (v == null) return null
  const t = String(v).trim()
  return t.length ? t : null
}

// Within a single uploaded file, collapse exact (code, lower(name)) duplicates
// (the May file lists "278 EDSA Boni" twice). Keep the FIRST occurrence and emit
// one warning per dropped dup. Different names sharing a code are NOT dupes.
export function dedupeByKey(
  rows: NormalizedStoreRow[],
  sheet: string,
): { rows: NormalizedStoreRow[]; warnings: ParseWarning[] } {
  const seen = new Map<string, NormalizedStoreRow>()
  const warnings: ParseWarning[] = []
  for (const r of rows) {
    const k = storeKey(r.store_code, r.store_name)
    if (seen.has(k)) {
      warnings.push({
        sheet, rowRef: `${r.store_code} ${r.store_name}`,
        reason: 'Duplicate store in file — kept the first occurrence.',
        raw: `${r.store_code} | ${r.store_name}`,
      })
      continue
    }
    seen.set(k, r)
  }
  return { rows: Array.from(seen.values()), warnings }
}
