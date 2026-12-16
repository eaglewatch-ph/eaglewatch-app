// lib/doc201/expiry.ts
//
// Client-safe 201-expiry core. Deliberately does NOT import ./types (which
// pulls in SheetJS/xlsx) so 'use client' components and PortalBadgeProvider
// can import it without dragging the parser into the browser bundle.
// DOC201_DOC_KEYS lives HERE; ./types re-exports it for the importer side.

import { diffDaysPHT } from '@/lib/datetime/pht'

/** The eight record-based 201-list document types, in file column order.
 *
 *  This is the single source of truth for the whole 201 program: the parser,
 *  the diff engine, every grid / roster / portal / PDF surface and every CSV
 *  export iterate it, so adding a key here propagates everywhere. The only
 *  things that do NOT follow automatically are the SQL key list
 *  `public.doc201_doc_keys()` (latest migration: 20270228090000), which must change
 *  together with this list, and the header matchers in ./types. */
export const DOC201_DOC_KEYS = [
  'neuro_psych',
  'drug_test',
  'nbi_clearance',
  'barangay_clearance',
  'police_clearance',
  'medical_cert',
  'chest_xray',
  'training_sbr',
] as const
export type Doc201DocKey = (typeof DOC201_DOC_KEYS)[number]

/** Short column labels for the doc grid (portal + admin drill-down). Kept
 *  short because they are table headers in a 9-column grid (eight types plus LESC) — "APE" and
 *  "Chest PA" are the medical officer's own shorthand. */
export const DOC201_DOC_SHORT_LABELS: Record<Doc201DocKey, string> = {
  neuro_psych: 'Neuro-Psych',
  drug_test: 'Drug Test',
  nbi_clearance: 'NBI',
  barangay_clearance: 'Barangay',
  police_clearance: 'Police',
  medical_cert: 'APE',
  chest_xray: 'Chest PA',
  training_sbr: 'Training',
}

/** LESC (employees.license_expiry_date) rides the doc grids as a sixth
 *  pseudo-type. It is NOT an employee_document_records type — readers build
 *  its records from the employees column via lescRecords(). */
export const DOC201_LESC_KEY = 'lesc' as const
export type Doc201GridKey = Doc201DocKey | typeof DOC201_LESC_KEY
export const DOC201_GRID_KEYS: readonly Doc201GridKey[] = [...DOC201_DOC_KEYS, DOC201_LESC_KEY]
export const DOC201_GRID_SHORT_LABELS: Record<Doc201GridKey, string> = {
  ...DOC201_DOC_SHORT_LABELS,
  [DOC201_LESC_KEY]: 'LESC',
}

/** Full document names for row-per-document surfaces (guard "My Documents",
 *  the profile Overview's 201 card) — the short labels above stay reserved
 *  for the 9-column grids where width is scarce. */
export const DOC201_GRID_FULL_LABELS: Record<Doc201GridKey, string> = {
  neuro_psych: 'Neuro-Psychiatric Test', drug_test: 'Drug Test',
  nbi_clearance: 'NBI Clearance', barangay_clearance: 'Barangay Clearance',
  police_clearance: 'Police Clearance', medical_cert: 'Annual Physical Exam (APE)',
  chest_xray: 'Chest X-Ray (PA)', training_sbr: 'License Training Certificate',
  lesc: 'Security License (LESC)',
}

/** The two doc types the medical officer owns (owner decision 2026-08-05:
 *  APE + Chest PA only — NOT Neuro-Psych/Drug Test). Drives the "Medical
 *  only" preset links on the three chase-PDF surfaces. */
export const DOC201_MEDICAL_KEYS: readonly Doc201GridKey[] = ['medical_cert', 'chest_xray']

/** `?types=` (comma-list of grid keys) → validated subset in canonical
 *  DOC201_GRID_KEYS order, deduped. Unknown keys are dropped;
 *  null/empty/all-invalid → null = no filter (the routes degrade to the
 *  unfiltered PDF, never a 4xx). */
export function parseDocTypesParam(raw: string | null | undefined): Doc201GridKey[] | null {
  if (!raw) return null
  const wanted = new Set(raw.split(',').map((s) => s.trim()).filter(Boolean))
  const keys = DOC201_GRID_KEYS.filter((k) => wanted.has(k))
  return keys.length > 0 ? [...keys] : null
}

function isMedicalPreset(keys: readonly Doc201GridKey[]): boolean {
  return keys.length === DOC201_MEDICAL_KEYS.length && DOC201_MEDICAL_KEYS.every((k) => keys.includes(k))
}

/** Wording for the non-grid documents (the "Other 201 documents" checkbox and the scope line). */
export const DOC201_OTHER_DOCS_LABEL = 'Other 201 documents'

/** Human scope line for a filtered chase output (PDF title + subtitle, Excel title block) — a filtered
 *  printout must be visually distinguishable from the full chase list.
 *
 *  `other` says whether Bring-original lines for documents outside the grid are in scope. It defaults to
 *  "yes only when there is no key list at all", which is what every `?types=` link meant before the
 *  per-document selection existed (a key list never carried non-grid lines); callers that parse the
 *  selection (./doc-selection) pass it explicitly. Null = the unfiltered chase list. */
export function docTypesScopeLabel(
  keys: readonly Doc201GridKey[] | null,
  other: boolean = keys === null,
): string | null {
  if (!keys) return other ? null : `Selected documents (${DOC201_GRID_KEYS.map((k) => DOC201_GRID_SHORT_LABELS[k]).join(', ')})`
  const names = [...keys.map((k) => DOC201_GRID_SHORT_LABELS[k]), ...(other ? [DOC201_OTHER_DOCS_LABEL] : [])].join(', ')
  return isMedicalPreset(keys) && !other ? `Medical documents (${names})` : `Selected documents (${names})`
}

/** Filename suffix for a filtered chase output: '' | '-medical' | '-filtered'. Same `other` default as above. */
export function docTypesFileSuffix(
  keys: readonly Doc201GridKey[] | null,
  other: boolean = keys === null,
): string {
  if (!keys) return other ? '' : '-filtered'
  return isMedicalPreset(keys) && !other ? '-medical' : '-filtered'
}

/** "Expiring soon" horizon (spec: owner decision, 30 days). */
export const DOC201_EXPIRING_WINDOW_DAYS = 30
/** Header line turns amber when the last import is older than this. */
export const DOC201_IMPORT_STALE_DAYS = 21

/** A lapse of a year or more is "severe" — drives the roster's darker-red tone
 *  and the doc201-severe-guards anomaly. Shared so the two cannot drift.
 *  The `doc201_severe_by_guard` RPC hard-codes the same 365 in SQL (it cannot
 *  import this) — keep them in step. */
export const DOC201_SEVERE_OVERDUE_DAYS = 365

export type DocExpiryState = 'expired' | 'expiring' | 'ok'

/**
 * expired  = strictly before today (already lapsed)
 * expiring = today .. today+window inclusive (due today counts as expiring —
 *            it is still actionable, not yet a violation)
 * ok       = beyond the window
 */
export function classifyExpiry(
  expiry: string,
  today: string,
  windowDays: number = DOC201_EXPIRING_WINDOW_DAYS,
): DocExpiryState {
  const d = diffDaysPHT(today, expiry) // positive = future
  if (d < 0) return 'expired'
  if (d <= windowDays) return 'expiring'
  return 'ok'
}

export type Doc201ChipCounts = { expired: number; expiring: number }

/**
 * Per-guard chip counts from raw (employeeId, expiryDate) record pairs.
 * Guards whose docs are all 'ok' are omitted entirely — the roster chip
 * renders nothing for them and the map stays small.
 */
export function summarizeChipCounts(
  records: { employeeId: string; expiryDate: string }[],
  today: string,
): Map<string, Doc201ChipCounts> {
  const out = new Map<string, Doc201ChipCounts>()
  for (const r of records) {
    const state = classifyExpiry(r.expiryDate, today)
    if (state === 'ok') continue
    const entry = out.get(r.employeeId) ?? { expired: 0, expiring: 0 }
    if (state === 'expired') entry.expired += 1
    else entry.expiring += 1
    out.set(r.employeeId, entry)
  }
  return out
}

/** Per-document-type import counters, surfaced in the import preview so a
 *  bulk import's headline numbers are checkable per doc type instead of only
 *  as one cross-type total. */
export interface Doc201PerTypeStat {
  /** New employee_document_records rows for this type. */
  created: number
  /** Existing rows whose expiry this import changes. */
  updated: number
  /** Rows whose INCOMING expiry is already past the import date — counted
   *  whether or not the value changed, so it reads as "how much of this type
   *  arrives already lapsed". */
  expiredIncoming: number
}
export type Doc201PerTypeStats = Record<Doc201DocKey, Doc201PerTypeStat>

export function zeroPerTypeStats(): Doc201PerTypeStats {
  const out = {} as Doc201PerTypeStats
  for (const k of DOC201_DOC_KEYS) out[k] = { created: 0, updated: 0, expiredIncoming: 0 }
  return out
}

/** Fixed display order for the profile Overview's 201 Documents card (owner
 *  decision 2026-08-24): Security License first, then its training certificate, then the medical pair, then
 *  the clearances, then the rest. FIXED on purpose — every guard's card has
 *  the same rows in the same places; urgency is carried by colour/badges/the
 *  pending callout, never by position. Exhaustive Record: adding a grid key
 *  without ranking it is a compile error, so the card can never silently
 *  drop a document (an ordered array would). */
export const DOC201_PROFILE_DOC_RANK: Record<Doc201GridKey, number> = {
  [DOC201_LESC_KEY]: 0,
  training_sbr: 1,
  medical_cert: 2,
  chest_xray: 3,
  nbi_clearance: 4,
  police_clearance: 5,
  barangay_clearance: 6,
  neuro_psych: 7,
  drug_test: 8,
}
