// lib/movements/import-match.ts
//
// Pure helpers for matching pasted daily-sheet rows to employees and
// detachments. No DB access — the server action (import/actions.ts) feeds
// these the candidates it fetched (via searchEmployees / searchDetachments)
// and uses the disambiguation result to decide guess-vs-flag.
//
// Design principle (inherited from the importer): NEVER guess wrong. When
// the signals can't narrow to exactly one confident match, return null so
// the caller flags the row for a manual pick — it does not pick arbitrarily.

import { EMPLOYEE_INACTIVE_STATUSES } from '@/lib/employee-statuses'
import { foldAccents } from '@/lib/text/unaccent'

export { foldAccents }

// Name suffixes / honorifics that the sheet and the DB place inconsistently
// ("Race Jr, Leguba S." vs DB "Race, Leguba S. Jr."). Dropped from the
// search query so they're never a *required* token — token-AND already makes
// order irrelevant, but a suffix the DB omits entirely must not gate a match.
const NAME_SUFFIXES = new Set(['jr', 'sr', 'ii', 'iii', 'iv', 'v'])

const INACTIVE = new Set<string>(EMPLOYEE_INACTIVE_STATUSES)

/** Lowercase, accent-fold, collapse whitespace — the canonical compare form. */
export function normLoose(s: string): string {
  return foldAccents((s ?? '').trim().toLowerCase()).replace(/\s+/g, ' ')
}

/** Strip leading zeros from a guard code so "04563" and "4563" are one key.
 *  All-zero / empty input falls back to the trimmed original. */
export function stripLeadingZeros(code: string): string {
  const t = (code ?? '').trim()
  const s = t.replace(/^0+/, '')
  return s.length ? s : t
}

/** The canonical lookup key for a guard code (zero-insensitive). */
export function codeKey(code: string): string {
  return stripLeadingZeros((code ?? '').trim())
}

/** The DB guard_code values worth querying for one sheet code: the raw form
 *  AND the zero-stripped form, so an exact `.in()` match works whichever way
 *  the leading zeros fall. Deduped, blanks removed. */
export function codeVariants(code: string): string[] {
  const raw = (code ?? '').trim()
  if (!raw) return []
  return Array.from(new Set([raw, stripLeadingZeros(raw)].filter(Boolean)))
}

/** Significant tokens of a string (folded, lowercased, suffix & punctuation
 *  stripped, single chars dropped). */
function sigTokens(s: string): string[] {
  return normLoose(s)
    .replace(/[.,]/g, ' ')
    .split(/\s+/)
    .map((t) => t.replace(/[^\p{L}\p{N}-]/gu, ''))
    .filter((t) => t.length > 1 && !NAME_SUFFIXES.has(t))
}

/** ALL significant name tokens (order-independent). Used to SCORE candidate
 *  overlap during disambiguation — NOT to filter the search (see below). */
export function nameTokens(name: string): string[] {
  return sigTokens(name)
}

/**
 * The query string handed to searchEmployees. Crucially this is NARROWER than
 * the full name: searchEmployees ANDs every token, and the sheet often spells
 * out a middle/maternal name the DB only abbreviates ("Nestor Hermosa Jr" in
 * the sheet vs "Nestor H. Jr." stored) — so requiring %hermosa% would exclude
 * the right guard. We search on the reliably-stored parts only — the SURNAME
 * (before the comma) + the FIRST given name — and let pickBestGuard use the
 * remaining spelled-out names to rank/disambiguate the candidates. Falls back
 * to all tokens when there's no "Last, First" comma. Empty → skip the fallback.
 */
export function searchNameQuery(name: string): string {
  const folded = normLoose(name)
  const comma = folded.indexOf(',')
  if (comma >= 0) {
    const surname = sigTokens(folded.slice(0, comma))
    const given = sigTokens(folded.slice(comma + 1))
    const q = [...surname, ...(given.length ? [given[0]] : [])]
    if (q.length) return q.join(' ')
  }
  return sigTokens(folded).join(' ')
}

export type GuardCandidate = {
  id: string
  full_name: string
  status: string | null
  detachment_id: string | null
  detachment_name: string | null
}

export type PickContext = {
  /** Significant tokens of the sheet's detachment cell (parenthetical-stripped
   *  core), if any — used to prefer a candidate posted there. */
  sheetDetTokens: string[]
  /** The sheet's name tokens — used to score spelled-out-name overlap. */
  sheetNameTokens: string[]
}

const isActive = (status: string | null): boolean => !!status && !INACTIVE.has(status)

/** True when every sheet detachment token appears in the candidate's
 *  detachment name (token-AND, order-independent). Empty sheet tokens → false
 *  (no signal). */
function detachmentMatches(cand: GuardCandidate, sheetDetTokens: string[]): boolean {
  if (sheetDetTokens.length === 0 || !cand.detachment_name) return false
  const hay = normLoose(cand.detachment_name)
  return sheetDetTokens.every((t) => hay.includes(t))
}

/** How many sheet name tokens appear in the candidate's full_name. */
function nameOverlap(cand: GuardCandidate, sheetNameTokens: string[]): number {
  if (sheetNameTokens.length === 0) return 0
  const hay = normLoose(cand.full_name)
  return sheetNameTokens.reduce((n, t) => (hay.includes(t) ? n + 1 : n), 0)
}

/**
 * Disambiguate guard candidates returned by a name search. Returns the single
 * best match, or null when still genuinely ambiguous (caller → manual pick).
 *
 * Tie-break order (each step only narrows; never picks arbitrarily):
 *   1. exactly one candidate                → that one
 *   2. posted at the sheet's detachment     → if exactly one, that one
 *   3. most sheet name tokens present       → if a unique top scorer, that one
 *   4. exactly one active (non-separated)   → that one
 *   else → null (ambiguous)
 */
export function pickBestGuard(candidates: GuardCandidate[], ctx: PickContext): GuardCandidate | null {
  if (candidates.length === 0) return null
  if (candidates.length === 1) return candidates[0]

  let pool = candidates

  // 2. Detachment match.
  const byDet = pool.filter((c) => detachmentMatches(c, ctx.sheetDetTokens))
  if (byDet.length === 1) return byDet[0]
  if (byDet.length > 1) pool = byDet

  // 3. Best spelled-out-name overlap (prefers "Paul Marvin Soreta" over a
  //    different "Paul" when the sheet spells the middle/maternal name).
  const scored = pool.map((c) => ({ c, score: nameOverlap(c, ctx.sheetNameTokens) }))
  const top = Math.max(...scored.map((s) => s.score))
  const topPool = scored.filter((s) => s.score === top).map((s) => s.c)
  if (topPool.length === 1) return topPool[0]
  pool = topPool

  // 4. Single active candidate.
  const active = pool.filter((c) => isActive(c.status))
  if (active.length === 1) return active[0]

  return null
}

// ── Adjacent-code trap: does the code-matched guard's name fit the row? ─────
// A guard code that resolves cleanly is trusted absolutely by the code path —
// it never looks at the name the sheet wrote on that same row. That is how
// a guard who had resigned years earlier received the next code's sick leave: an
// off-by-one on the code, with the right name sitting in plain text one column
// over, and nothing comparing the two.
//
// Only meaningful for code / prev_code matches. A name-matched row overlaps by
// construction, and a hand-picked row is a deliberate human choice.

export type NameCheck =
  | 'match'            // surname (or, with no comma to split on, some token) agrees
  | 'surname_differs'  // given name agrees but the surname doesn't — married name? typo? worth an eyeball
  | 'unrelated'        // no signal in common — almost certainly the wrong guard

/** True when two tokens are the same word allowing for stored abbreviations and
 *  single-character typos. Thresholds are deliberately length-gated: short
 *  tokens ("dela", "san") collide far too easily to fuzzy-match. */
function tokenAkin(a: string, b: string): boolean {
  if (a === b) return true
  // Containment: "delacruz" vs "cruz", "mac donald" vs "macdonald".
  if (a.length >= 4 && b.length >= 4 && (a.includes(b) || b.includes(a))) return true
  // One edit (insert/delete/substitute) — sheet typos. Long tokens only.
  return a.length >= 5 && b.length >= 5 && withinOneEdit(a, b)
}

/** Bounded edit-distance check: are `a` and `b` at most one edit apart? Cheaper
 *  and clearer than a full Levenshtein matrix when the threshold is 1. */
function withinOneEdit(a: string, b: string): boolean {
  const [short, long] = a.length <= b.length ? [a, b] : [b, a]
  if (long.length - short.length > 1) return false
  let i = 0, j = 0, edits = 0
  while (i < short.length && j < long.length) {
    if (short[i] === long[j]) { i++; j++; continue }
    if (++edits > 1) return false
    if (short.length === long.length) { i++; j++ } else { j++ }   // substitute vs insert
  }
  return edits + (long.length - j) + (short.length - i) <= 1
}

function anyAkin(as: string[], bs: string[]): boolean {
  return as.some((a) => bs.some((b) => tokenAkin(a, b)))
}

/** Split "Last, First M." into its two token sets. `hasComma` false means the
 *  string carried no surname/given boundary to split on. */
function nameParts(name: string): { surname: string[]; given: string[]; hasComma: boolean } {
  const folded = normLoose(name)
  const comma = folded.indexOf(',')
  if (comma < 0) return { surname: [], given: sigTokens(folded), hasComma: false }
  return {
    surname: sigTokens(folded.slice(0, comma)),
    given: sigTokens(folded.slice(comma + 1)),
    hasComma: true,
  }
}

/**
 * Compare the name the sheet wrote on a row against the name of the guard its
 * code resolved to.
 *
 * Biased hard towards silence — a false "wrong guard" chip on a legitimate row
 * trains admins to ignore the chip, which costs more than the rare miss:
 *   - no tokens on either side  → 'match' (no signal; never cry wolf)
 *   - either side has no comma  → compare whole token pools, any hit is enough
 *     (without a reliable surname boundary the strict test would misfire on
 *     "Brisa Morvel" vs "Morvel, Brisa P.")
 *   - both sides split cleanly  → the SURNAME is the signal; a given-name-only
 *     hit is a soft 'surname_differs', nothing in common is 'unrelated'
 */
export function compareSheetGuardName(sheetName: string, dbFullName: string): NameCheck {
  const s = nameParts(sheetName)
  const d = nameParts(dbFullName)
  const sAll = [...s.surname, ...s.given]
  const dAll = [...d.surname, ...d.given]
  if (sAll.length === 0 || dAll.length === 0) return 'match'

  if (!s.hasComma || !d.hasComma) {
    return anyAkin(sAll, dAll) ? 'match' : 'unrelated'
  }
  if (anyAkin(s.surname, d.surname)) return 'match'
  // Surname missed. Any other signal keeps it a warning rather than a block —
  // including the cross pairings, which catch a sheet that swapped the halves.
  if (anyAkin(s.given, d.given) || anyAkin(s.surname, d.given) || anyAkin(s.given, d.surname)) {
    return 'surname_differs'
  }
  return 'unrelated'
}

// ── Detachment-by-name disambiguation ──────────────────────────────────────
// Only used when a matched guard has no current detachment_id and we resolve
// from the sheet's detachment cell. The sheet writes "Name (Client Corp.)";
// the parenthetical is sometimes the *distinguishing* part ("(Mega Town)"),
// so we keep it as a fallback signal rather than always discarding it.

export type DetachmentCandidate = { id: string; name: string }

/** The detachment core (parentheticals removed) and the full raw string, both
 *  significant-token arrays, from a sheet detachment cell. */
export function detachmentSheetParts(raw: string): { core: string[]; full: string[] } {
  const stripped = (raw ?? '').replace(/\([^)]*\)/g, ' ')
  const toks = (s: string) =>
    normLoose(s)
      .replace(/[.,]/g, ' ')
      .split(/\s+/)
      .map((t) => t.replace(/[^\p{L}\p{N}-]/gu, ''))
      // Keep multi-char words AND single digits — "Uptown 4" vs "Uptown 8"
      // differ only by the digit, so a bare "4" is significant for a
      // detachment (unlike a single-letter middle initial in a name).
      .filter((t) => t.length > 1 || /^\d$/.test(t))
  return { core: toks(stripped), full: toks(raw) }
}

function detTokenAll(cand: DetachmentCandidate, tokens: string[]): boolean {
  if (tokens.length === 0) return false
  const hay = normLoose(cand.name)
  return tokens.every((t) => hay.includes(t))
}

/**
 * Pick the detachment for a sheet cell from candidates the caller fetched.
 * Conservative: returns a single match or null (never a wrong guess).
 *   1. exact (case/accent-insensitive) name equality        → that one
 *   2. all CORE tokens present in exactly one candidate      → that one
 *   3. if >1 core matches, the parenthetical disambiguates   → if exactly one
 *      candidate also matches the full tokens, that one
 *   else → null
 */
export function pickBestDetachment(
  candidates: DetachmentCandidate[],
  raw: string,
): DetachmentCandidate | null {
  if (candidates.length === 0) return null
  const { core, full } = detachmentSheetParts(raw)

  const exact = candidates.filter((c) => normLoose(c.name) === normLoose(raw.replace(/\([^)]*\)/g, '').trim()))
  if (exact.length === 1) return exact[0]

  const coreHits = candidates.filter((c) => detTokenAll(c, core))
  if (coreHits.length === 1) return coreHits[0]
  if (coreHits.length > 1) {
    const fullHits = coreHits.filter((c) => detTokenAll(c, full))
    if (fullHits.length === 1) return fullHits[0]
  }
  return null
}
