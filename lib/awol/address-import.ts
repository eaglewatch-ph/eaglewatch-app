// lib/awol/address-import.ts
//
// Pure CSV parser + matcher for bulk mailing-address imports (AWOL PR6).
// Mirrors lib/detachments/import.ts: takes a raw CSV string and a candidate
// employee list as arguments — no I/O, no Supabase. Returns four buckets.
//
// Invariants (spec docs/superpowers/specs/2026-07-02-awol-address-import-design.md):
//   - guard_code match first; full_name fallback (case-insensitive) when the
//     code is missing OR resolves to no employee (CLAUDE.md #16 — reapplied
//     guards carry stale codes in external files). NEVER writes guard_code.
//   - Blank cell = field absent from the patch (no clear-via-import).
//   - Same guard matched by ≥2 rows → last row wins, flagged duplicate.

import Papa from 'papaparse'
import { addressCompleteness, type AwolAddress } from './address-complete'

export type AddressImportCandidate = {
  id: string
  guard_code: string | null
  full_name: string | null
} & AwolAddress

export type AddressField =
  | 'address_street' | 'address_barangay' | 'address_city' | 'address_postal_code'

export type AddressPatch = Partial<Record<AddressField, string>>

export type MatchedAddressRow = {
  employeeId: string
  guardCode: string
  fullName: string
  matchedBy: 'guard_code' | 'full_name'
  patch: AddressPatch
  /** Per-field diff vs current DB values — only fields whose value actually changes. */
  changes: Partial<Record<AddressField, { from: string | null; to: string }>>
  noChange: boolean
  stillNotMailable: boolean
  duplicate: boolean
}

export type ParsedAddressImport = {
  matched: MatchedAddressRow[]
  unmatched: { key: string }[]
  ambiguous: { key: string; count: number }[]
  invalid: { key: string; error: string }[]
}

/** Normalized header → canonical address field. All other columns ignored. */
const HEADER_ALIASES: Record<string, AddressField> = {
  address_street: 'address_street',       street: 'address_street',
  address_barangay: 'address_barangay',   barangay: 'address_barangay',
  address_city: 'address_city',           city: 'address_city',
  address_postal_code: 'address_postal_code', postal_code: 'address_postal_code',
}

const norm = (h: string) => h.trim().toLowerCase()

type HeaderMap = { codeCol: string | null; nameCol: string | null; fieldCols: { col: string; field: AddressField }[] }

function mapHeaders(fields: string[]): HeaderMap | { error: string } {
  let codeCol: string | null = null
  let nameCol: string | null = null
  const fieldCols: { col: string; field: AddressField }[] = []
  const colForField = new Map<AddressField, string>()
  for (const col of fields) {
    const n = norm(col)
    if (n === 'guard_code') codeCol = col
    else if (n === 'full_name') nameCol = col
    else if (HEADER_ALIASES[n]) {
      const field = HEADER_ALIASES[n]
      const prev = colForField.get(field)
      if (prev !== undefined) {
        // A canonical column AND its alias (e.g. address_city + city) would
        // silently overwrite each other when building the patch — reject.
        return { error: `Duplicate columns for the same field: ${field} — keep only one of ${prev}/${col}.` }
      }
      colForField.set(field, col)
      fieldCols.push({ col, field })
    }
  }
  if (fieldCols.length === 0) {
    return { error: 'No address columns found. Expected headers like address_street, address_barangay, address_city, address_postal_code (or street/barangay/city/postal_code).' }
  }
  if (!codeCol && !nameCol) {
    return { error: 'No guard_code or full_name column found — the importer needs one to match rows to guards.' }
  }
  return { codeCol, nameCol, fieldCols }
}

function parseRows(csv: string): { rows: Record<string, string>[]; headers: HeaderMap } | { error: string } {
  const parsed = Papa.parse<Record<string, string>>(csv, { header: true, skipEmptyLines: true })
  const headers = mapHeaders(parsed.meta.fields ?? [])
  if ('error' in headers) return headers
  return { rows: parsed.data, headers }
}

/**
 * Cheap first pass used by the server actions to know WHICH employees to
 * fetch (chunked) before running the full parse. Returns one trimmed
 * { code, name } pair per data row.
 */
export function extractImportKeys(csv: string): { rows: { code: string; name: string }[] } | { error: string } {
  const p = parseRows(csv)
  if ('error' in p) return p
  const { rows, headers } = p
  return {
    rows: rows.map((row) => ({
      code: headers.codeCol ? (row[headers.codeCol] ?? '').trim() : '',
      name: headers.nameCol ? (row[headers.nameCol] ?? '').trim() : '',
    })),
  }
}

/**
 * Parse a CSV string of mailing-address updates and classify each row.
 *
 * KEY COLUMNS + RESOLUTION ORDER (per row):
 *   1. Match by `guard_code` (exact, trimmed) when the cell is non-blank and
 *      hits a candidate.
 *   2. Otherwise fall back to `full_name` (trimmed, case-insensitive) — this
 *      covers both a blank code cell AND a stale code that resolves to no
 *      employee (CLAUDE.md #16, reapplied guards). The stale code is never
 *      written back; `guard_code` is NEVER part of the patch.
 *   3. Name hits ≥2 candidates → `ambiguous`; no hit at all → `unmatched`.
 *
 * ROW RULES:
 *   - Blank address cell = field ABSENT from the patch (no clear-via-import).
 *   - A row with no code and no name, or with a key but all address cells
 *     blank, goes to `invalid`.
 *   - Multiple rows resolving to the same employee: the LAST row wins and the
 *     surviving entry is flagged `duplicate` (first-seen output order kept).
 */
export function parseAddressImport(
  csv: string,
  candidates: AddressImportCandidate[],
): ParsedAddressImport {
  const p = parseRows(csv)
  if ('error' in p) return { matched: [], unmatched: [], ambiguous: [], invalid: [{ key: '—', error: p.error }] }
  const { rows, headers } = p

  const codeMap = new Map<string, AddressImportCandidate>()
  const nameMap = new Map<string, AddressImportCandidate[]>()
  for (const c of candidates) {
    const code = (c.guard_code ?? '').trim()
    if (code) codeMap.set(code, c)
    const name = (c.full_name ?? '').trim().toLowerCase()
    if (name) {
      const list = nameMap.get(name) ?? []
      list.push(c)
      nameMap.set(name, list)
    }
  }

  // Keyed by employeeId so a later row for the same guard replaces the earlier
  // one (last-wins) while preserving first-seen output order.
  const matchedById = new Map<string, MatchedAddressRow>()
  const order: string[] = []
  const unmatched: ParsedAddressImport['unmatched'] = []
  const ambiguous: ParsedAddressImport['ambiguous'] = []
  const invalid: ParsedAddressImport['invalid'] = []

  for (const row of rows) {
    const code = headers.codeCol ? (row[headers.codeCol] ?? '').trim() : ''
    const name = headers.nameCol ? (row[headers.nameCol] ?? '').trim() : ''
    const key = [code, name].filter(Boolean).join(' / ')

    if (!code && !name) {
      invalid.push({ key: '—', error: 'Row has no guard_code and no full_name.' })
      continue
    }

    // Build the patch: non-empty trimmed cells ONLY (blank = leave unchanged).
    const patch: AddressPatch = {}
    for (const { col, field } of headers.fieldCols) {
      const v = (row[col] ?? '').trim()
      if (v) patch[field] = v
    }
    if (Object.keys(patch).length === 0) {
      invalid.push({ key, error: 'No address values in this row (all cells blank).' })
      continue
    }

    // Resolve: code first; name fallback when code missing OR unmatched (#16).
    let cand: AddressImportCandidate | undefined
    let matchedBy: MatchedAddressRow['matchedBy'] = 'guard_code'
    if (code && codeMap.has(code)) {
      cand = codeMap.get(code)
    } else if (name) {
      const hits = nameMap.get(name.toLowerCase()) ?? []
      if (hits.length >= 2) {
        ambiguous.push({ key, count: hits.length })
        continue
      }
      cand = hits[0]
      matchedBy = 'full_name'
    }
    if (!cand) {
      unmatched.push({ key })
      continue
    }

    // Per-field diff vs current values (trimmed compare).
    const changes: MatchedAddressRow['changes'] = {}
    for (const [field, to] of Object.entries(patch) as [AddressField, string][]) {
      const from = cand[field]
      if ((from ?? '').trim() !== to) changes[field] = { from, to }
    }

    const merged: AwolAddress = {
      address_street:      patch.address_street      ?? cand.address_street,
      address_barangay:    patch.address_barangay    ?? cand.address_barangay,
      address_city:        patch.address_city        ?? cand.address_city,
      address_postal_code: patch.address_postal_code ?? cand.address_postal_code,
    }

    const isDup = matchedById.has(cand.id)
    const entry: MatchedAddressRow = {
      employeeId: cand.id,
      guardCode: (cand.guard_code ?? '').trim(),
      fullName: (cand.full_name ?? '').trim(),
      matchedBy,
      patch,
      changes,
      noChange: Object.keys(changes).length === 0,
      stillNotMailable: !addressCompleteness(merged).mailable,
      duplicate: isDup,
    }
    if (!isDup) order.push(cand.id)
    matchedById.set(cand.id, entry)
  }

  return {
    matched: order.map((id) => matchedById.get(id)!),
    unmatched,
    ambiguous,
    invalid,
  }
}
