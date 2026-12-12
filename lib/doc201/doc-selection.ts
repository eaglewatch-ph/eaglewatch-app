// lib/doc201/doc-selection.ts
//
// The chase list's per-document include/exclude selection, as ONE pure value
// shared by the admin page, ChaseGrid, the supervisors' portal tab, every chase
// PDF route, the Excel route and the Bring-original outputs. Client-safe (it
// imports only ./expiry), so 'use client' components use the same parser the
// server routes do and a pasted URL means the same thing everywhere.
//
// The URL form is the single shared `?types=` parameter, an include-list:
//
//   no `?types=`                 every grid document PLUS other 201 documents
//   `?types=a,b`                 only grid documents a and b; NO non-grid
//                                "Bring original" lines (this is how every
//                                preset link has always meant it: Medical only
//                                keeps excluding other documents)
//   `?types=a,b,other`           grid documents a and b AND the non-grid ones
//
// `other` governs only the "Bring original" lines for documents outside the
// eight grid columns (the grid has no column for them). It is NOT a grid key,
// so `parseDocTypesParam` (./expiry) keeps ignoring it and the clinic-batch
// route that still uses that parser is unaffected.
//
// A selection always holds at least one grid document. `?types=other` (or any
// value with no valid grid key) means "no usable filter" and resolves to the
// full selection, exactly like a hand-edited unknown key always has: a chase
// list with no columns is not a list, and the routes degrade, never 4xx.

import {
  DOC201_GRID_KEYS, DOC201_MEDICAL_KEYS, DOC201_OTHER_DOCS_LABEL, docTypesFileSuffix, docTypesScopeLabel,
  type Doc201GridKey,
} from './expiry'

export { DOC201_OTHER_DOCS_LABEL }

/** The non-grid token in `?types=`. */
export const DOC201_OTHER_DOCS_TOKEN = 'other'

export interface Doc201DocSelection {
  /** Selected grid documents, canonical DOC201_GRID_KEYS order, deduped, never empty. */
  keys: readonly Doc201GridKey[]
  /** Whether Bring-original lines for documents outside the grid are in scope. */
  other: boolean
}

const GRID_KEY_SET = new Set<string>(DOC201_GRID_KEYS)

/** Every document: the default view and the "All" preset. */
export const DOC201_FULL_SELECTION: Doc201DocSelection = { keys: DOC201_GRID_KEYS, other: true }

/** Canonicalise: grid order, deduped, empty falls back to the full selection. */
export function makeDocSelection(
  keys: Iterable<Doc201GridKey>, other: boolean,
): Doc201DocSelection {
  const wanted = new Set(keys)
  const ordered = DOC201_GRID_KEYS.filter((k) => wanted.has(k))
  return ordered.length > 0 ? { keys: ordered, other } : DOC201_FULL_SELECTION
}

/** `?types=` -> selection. See the header for the semantics. */
export function parseDocSelection(raw: string | null | undefined): Doc201DocSelection {
  if (!raw) return DOC201_FULL_SELECTION
  const tokens = new Set(raw.split(',').map((s) => s.trim()).filter(Boolean))
  const keys = DOC201_GRID_KEYS.filter((k) => tokens.has(k))
  if (keys.length === 0) return DOC201_FULL_SELECTION
  return { keys, other: tokens.has(DOC201_OTHER_DOCS_TOKEN) }
}

/** True for the default selection (every grid document + other), which has no URL form. */
export function isFullDocSelection(sel: Doc201DocSelection): boolean {
  return sel.other && sel.keys.length === DOC201_GRID_KEYS.length
}

/** Selection -> `?types=` value; null = no param (the full selection). */
export function serializeDocSelection(sel: Doc201DocSelection): string | null {
  if (isFullDocSelection(sel)) return null
  return [...sel.keys, ...(sel.other ? [DOC201_OTHER_DOCS_TOKEN] : [])].join(',')
}

/** `&types=...` / `?types=...` appended to an href that may already carry a query ('' for the full selection). */
export function withDocSelectionParam(href: string, sel: Doc201DocSelection): string {
  const v = serializeDocSelection(sel)
  if (v == null) return href
  return `${href}${href.includes('?') ? '&' : '?'}types=${v}`
}

/** The grid-key list the loaders / buildChaseListRows take: null when every grid document is selected (no filter). */
export function selectionDocKeys(sel: Doc201DocSelection): Doc201GridKey[] | null {
  return sel.keys.length === DOC201_GRID_KEYS.length ? null : [...sel.keys]
}

/** A preset chip's selection: `null` keys = the "All" chip = everything including other documents; a key list = exactly those, no other. */
export function presetDocSelection(keys: readonly Doc201GridKey[] | null): Doc201DocSelection {
  return keys == null ? DOC201_FULL_SELECTION : makeDocSelection(keys, false)
}

/** Flip one grid document. The last selected grid document cannot be removed (returns the selection unchanged). */
export function toggleGridDoc(sel: Doc201DocSelection, key: Doc201GridKey): Doc201DocSelection {
  if (sel.keys.includes(key)) {
    if (sel.keys.length <= 1) return sel
    return makeDocSelection(sel.keys.filter((k) => k !== key), sel.other)
  }
  return makeDocSelection([...sel.keys, key], sel.other)
}

export function toggleOtherDocs(sel: Doc201DocSelection): Doc201DocSelection {
  return { keys: sel.keys, other: !sel.other }
}

export function sameDocSelection(a: Doc201DocSelection, b: Doc201DocSelection): boolean {
  return a.other === b.other && a.keys.length === b.keys.length && a.keys.every((k, i) => k === b.keys[i])
}

/** The Medical-only preset (APE + Chest PA, nothing else). */
export function isMedicalSelection(sel: Doc201DocSelection): boolean {
  return !sel.other && sel.keys.length === DOC201_MEDICAL_KEYS.length && DOC201_MEDICAL_KEYS.every((k) => sel.keys.includes(k))
}

/**
 * Keep the Bring-original lines (or notes) the selection covers: a grid-document line is kept iff that document is selected; a line for a
 * document outside the grid is kept iff `other` is in effect. THE one filter every chase output applies, so a document the owner dropped
 * from the list cannot come back as a "Bring original" line on a PDF, the Excel or the screen.
 */
export function filterBringLines<T extends { docKey: string }>(lines: readonly T[], sel: Doc201DocSelection): T[]
/** A guard with no lines at all stays `undefined` (the PDF row builder treats it as "none"). */
export function filterBringLines<T extends { docKey: string }>(lines: readonly T[] | undefined, sel: Doc201DocSelection): T[] | undefined
export function filterBringLines<T extends { docKey: string }>(
  lines: readonly T[] | undefined, sel: Doc201DocSelection,
): T[] | undefined {
  if (!lines) return undefined
  return lines.filter((l) => (GRID_KEY_SET.has(l.docKey) ? sel.keys.includes(l.docKey as Doc201GridKey) : sel.other))
}

/** Scope line for a PDF / Excel title: null for the full selection, else "Selected documents (…, Other 201 documents)" / "Medical documents (…)". */
export function docSelectionScopeLabel(sel: Doc201DocSelection): string | null {
  return docTypesScopeLabel(selectionDocKeys(sel), sel.other)
}

/** Filename suffix for a filtered output: '' | '-medical' | '-filtered'. */
export function docSelectionFileSuffix(sel: Doc201DocSelection): string {
  return docTypesFileSuffix(selectionDocKeys(sel), sel.other)
}
