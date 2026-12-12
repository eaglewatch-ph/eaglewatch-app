// lib/detachments/import.ts
//
// Pure CSV parser + matcher for bulk detachment-data imports.
// Takes a raw CSV string and a detachment list as arguments — no I/O, no Supabase.
// Returns four buckets: matched (valid + resolved), unmatched (no det found),
// ambiguous (name resolves to ≥2 dets), invalid (validatePatch or email error).

import Papa from 'papaparse'
import type { RemediationPatch } from './remediation'
import { validatePatch, EMAIL_RE } from './remediation'

export type ImportDetachment = { id: string; name: string; client_id: string | null }

export type ParsedImport = {
  matched: { id: string; name: string; patch: RemediationPatch }[]
  unmatched: { key: string }[]
  ambiguous: { key: string }[]
  invalid: { id?: string; key: string; error: string }[]
}

/**
 * CSV headers we recognise and map to RemediationPatch keys.
 * All other columns are silently ignored.
 *
 * Special rule for client_email_recipients: since the file itself is
 * comma-delimited, multiple recipients inside a single cell MUST be
 * separated by semicolons (;). The importer splits on ";" and trims
 * each entry, producing a string[]. Example cell value:
 *   "alice@example.com; bob@example.com"
 */
const TRACKED_HEADERS = new Set([
  'client_email_recipients',
  'contact_number',
  'email',
  'primary_contact',
  'start_date',
  'address_1',
  'end_date',
])

/**
 * Parse a CSV string of detachment field updates and classify each row.
 *
 * KEY COLUMN:
 *   - If the CSV has a `detachment_id` header: match by exact ID.
 *   - Otherwise: match by `name` (trimmed, case-insensitive).
 *
 * VALIDATION ORDER (per row):
 *   1. Build the RemediationPatch from tracked columns.
 *   2. Pre-validate the `email` text field (validatePatch doesn't check its format).
 *   3. Run validatePatch. If either step produces an error → push to `invalid`
 *      (the row does NOT also appear in matched/ambiguous/unmatched).
 *   4. Resolve the detachment → matched / ambiguous / unmatched.
 */
export function parseDetachmentImport(
  csv: string,
  detachments: ImportDetachment[],
): ParsedImport {
  const parsed = Papa.parse<Record<string, string>>(csv, {
    header: true,
    skipEmptyLines: true,
  })

  const rows = parsed.data
  const fields = parsed.meta.fields ?? []

  const matched: ParsedImport['matched'] = []
  const unmatched: ParsedImport['unmatched'] = []
  const ambiguous: ParsedImport['ambiguous'] = []
  const invalid: ParsedImport['invalid'] = []

  // Determine match strategy once from the header row
  const useIdKey = fields.includes('detachment_id')

  // id → detachment for exact-id matching
  const idMap = new Map<string, ImportDetachment>()
  for (const d of detachments) {
    idMap.set(d.id, d)
  }

  // name (trimmed, lowercased) → id[] multimap for name-based matching
  const nameMap = new Map<string, string[]>()
  for (const d of detachments) {
    const key = d.name.trim().toLowerCase()
    const ids = nameMap.get(key) ?? []
    ids.push(d.id)
    nameMap.set(key, ids)
  }

  for (const row of rows) {
    // Determine the canonical key value for this row (used in all output buckets)
    const keyVal = useIdKey
      ? (row['detachment_id'] ?? '').trim()
      : (row['name'] ?? '').trim()

    // --- Step 1: build patch from tracked columns ---
    const patch: RemediationPatch = {}
    for (const col of fields) {
      if (!TRACKED_HEADERS.has(col)) continue
      const rawVal = row[col]
      if (rawVal === undefined) continue

      // A blank termination date in a CSV means "no change" — a date can be corrected but never erased, and
      // rejecting the whole row would throw away its other (valid) fields. (Single/bulk edits keep `cantClear`.)
      if (col === 'end_date' && !rawVal.trim()) continue

      if (col === 'client_email_recipients') {
        // Recipients inside one cell use ";" as separator (not "," — file is comma-delimited).
        // Split on ";", trim each entry, drop blanks → string[].
        patch.client_email_recipients = rawVal
          .split(';')
          .map((e) => e.trim())
          .filter(Boolean)
      } else {
        // All other tracked fields: store trimmed string value.
        ;(patch as Record<string, unknown>)[col] = rawVal.trim()
      }
    }

    // --- Step 2: pre-validate email format ---
    // validatePatch treats `email` as a plain text field (no format check).
    // We catch bad email addresses here so they surface in the invalid bucket.
    if ('email' in patch && patch.email) {
      if (!EMAIL_RE.test(patch.email)) {
        const id = useIdKey ? idMap.get(keyVal)?.id : undefined
        invalid.push({ id, key: keyVal, error: `Not a valid email: ${patch.email}` })
        continue
      }
    }

    // --- Step 3: canonical patch validation ---
    const validation = validatePatch(patch)
    if ('error' in validation) {
      // Resolve id when possible (for better UX on the error display)
      let resolvedId: string | undefined
      if (useIdKey) {
        resolvedId = idMap.get(keyVal)?.id
      } else {
        const ids = nameMap.get(keyVal.toLowerCase())
        if (ids?.length === 1) resolvedId = ids[0]
      }
      invalid.push({ id: resolvedId, key: keyVal, error: validation.error })
      continue
    }

    // --- Step 4: detachment resolution ---
    if (useIdKey) {
      const det = idMap.get(keyVal)
      if (!det) {
        unmatched.push({ key: keyVal })
      } else {
        matched.push({ id: det.id, name: det.name, patch })
      }
    } else {
      const normalKey = keyVal.toLowerCase()
      const ids = nameMap.get(normalKey)
      if (!ids || ids.length === 0) {
        unmatched.push({ key: keyVal })
      } else if (ids.length >= 2) {
        ambiguous.push({ key: keyVal })
      } else {
        const det = idMap.get(ids[0])!
        matched.push({ id: det.id, name: det.name, patch })
      }
    }
  }

  return { matched, unmatched, ambiguous, invalid }
}
