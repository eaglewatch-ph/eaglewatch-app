import { selectAllInChunks } from '@/lib/supabase/chunked-in'
import { EMPLOYEE_TRAINING_ONLY_STATUSES, PERMANENT_OUT_STATUS_IN_LIST, isPermanentOutStatus } from '@/lib/employee-statuses'
import { isSystemActor } from '@/lib/system-actor'
import { isAdminAccount } from '@/lib/account-links/user-buckets'
import type { MatchEmployeeRow } from './match-lookup'

// A Pending-profile row has no typed name, only the Google one (profiles.full_name). This suggests the employee it most likely is, by NAME.
// It is a hint for the admin, never a link: the admin compares and confirms in the same panel as a guard-code match.

const SUFFIXES = new Set(['jr', 'sr', 'ii', 'iii', 'iv'])
// Compound surnames up to "De la Cruz" / "Dela Cruz Santos"-style: the last 1 to 3 tokens of the Google name.
const MAX_LAST_NAME_TOKENS = 3
// Terms per request: a quoted imatch term costs ~60 bytes a letter once percent-encoded (a 10-letter surname ~640), so a request is packed by
// ENCODED SIZE, not by a count: terms are added while the percent-encoded `.or(...)` stays within MAX_REQUEST_ENCODED_BYTES. That budget is for the
// `.or(...)` alone, set below the ~4 KB the gateway is held to so the rest of the request URL fits too (#3360 R1-B3: path, select list, the status
// and login filters, order and range add roughly 350 bytes). A term that alone would not fit (~58 letters) is never sent: its profile gets no
// suggestion (all or nothing, see lastNameGuesses), so one absurdly long name can no longer push a request past the bound and make the whole lookup unavailable.
const MAX_REQUEST_ENCODED_BYTES = 3500
const MAX_TERM_ENCODED_BYTES = MAX_REQUEST_ENCODED_BYTES
const ENCODED_COMMA_BYTES = 3 // the `,` joining two terms, percent-encoded
const MAX_GOOGLE_NAME_TOKENS = 8

/** Lowercase, accents and punctuation removed, spaces collapsed ("Dela-Cruz, Jr." -> "dela cruz jr"). */
export function normalizeName(s: string | null | undefined): string {
  return (s ?? '')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
}

function googleTokens(googleName: string | null | undefined): string[] {
  const tokens = normalizeName(googleName).split(' ').filter(Boolean)
  while (tokens.length > 1 && SUFFIXES.has(tokens[tokens.length - 1])) tokens.pop()
  return tokens.length > MAX_GOOGLE_NAME_TOKENS ? [] : tokens
}

/** The last names a Google name could mean: its last 1 to 3 tokens joined (the first token is always the first name). If any guess's retrieval
 *  term would exceed MAX_TERM_ENCODED_BYTES, there are none (a partial candidate set could make a namesake look unique). */
export function lastNameGuesses(googleName: string | null | undefined): string[] {
  const t = googleTokens(googleName)
  const out: string[] = []
  for (let k = 1; k <= Math.min(MAX_LAST_NAME_TOKENS, t.length - 1); k++) {
    const guess = t.slice(-k).join(' ')
    // All or nothing: matchesName also accepts the longer compound surname, so fetching only the shorter guesses could miss a namesake
    // stored under the long one and present the one employee read as unique.
    if (encodeURIComponent(lastNameTerm(guess)).length > MAX_TERM_ENCODED_BYTES) return []
    out.push(guess)
  }
  return out
}

export type NameCandidate = { first_name: string | null; last_name: string | null }

function matchesName(t: string[], c: NameCandidate): boolean {
  const last = normalizeName(c.last_name)
  const first = normalizeName(c.first_name).split(' ')[0]
  if (!last || !first || t.length < 2 || t[0] !== first) return false
  for (let k = 1; k <= Math.min(MAX_LAST_NAME_TOKENS, t.length - 1); k++) {
    if (t.slice(-k).join(' ') === last) return true
  }
  return false
}

/** The one candidate whose name fits the Google name; none or several (two people with the same name) give null: no guessing. */
export function findUniqueNameMatch<C extends NameCandidate>(googleName: string | null | undefined, candidates: readonly C[]): C | null {
  const hits = findNameMatches(googleName, candidates)
  return hits.length === 1 ? hits[0] : null
}

/** Every candidate whose name fits the Google name (a one-word name fits none). */
export function findNameMatches<C extends NameCandidate>(googleName: string | null | undefined, candidates: readonly C[]): C[] {
  const t = googleTokens(googleName)
  if (t.length < 2) return []
  return candidates.filter((c) => matchesName(t, c))
}

// One quoted PostgREST imatch (case-insensitive regex) term. PostgREST cannot strip accents or punctuation, but matchesName compares the NORMALISED
// stored last name, so the retrieval must reach every stored spelling that normalises to the guess ("Peña" / "Pena" / "Šato" / "Sato", "Cruz-Santos" /
// "Cruz Santos" / a doubled space / a leading space or hyphen), or a same-name employee is never read and a namesake looks unique. So each letter of
// the guess becomes a class of itself, its capital and the Latin accent ranges normalizeName folds (U+00C0-024F, U+1E00-1EFF: a range, not a list of
// forms, to keep the term short), each followed by any run of non-alphanumerics (a stored decomposed spelling's combining marks, a hyphen or space
// inside "De la Cruz", a trailing dot: "Cruz 2."; a digit gets the same run); a separator of the guess is `.*`, and the whole pattern may start
// with non-alphanumerics. That over-reads on purpose; matchesName then decides with the same normalisation as the uniqueness check. The guess is
// already only a-z, 0-9 and spaces and no range character is a regex metacharacter or a quote, so the term stays whole.
const NON_ALNUM_RUN = '[^a-zA-Z0-9]*'
const ACCENTED_LATIN = 'À-ɏḀ-ỿ'
const looseRegex = (v: string) => {
  const body = v
    .split('')
    .map((c) => (c === ' ' ? '.*' : /[a-z]/.test(c) ? `[${c}${c.toUpperCase()}${ACCENTED_LATIN}]${NON_ALNUM_RUN}` : `${c}${NON_ALNUM_RUN}`))
    .join('')
    .replace(/(\.\*)+/g, '.*')
  return `^${NON_ALNUM_RUN}${body}$`
}
export const lastNameTerm = (v: string) => `last_name.imatch."${looseRegex(v)}"`

/** Split the terms' guesses into requests whose encoded `.or(...)` stays within MAX_REQUEST_ENCODED_BYTES (a term over the bound alone, which
 *  lastNameGuesses never lets through, would travel by itself). Greedy, in order. */
function packByEncodedSize(lastNames: string[]): string[][] {
  const chunks: string[][] = []
  let cur: string[] = []
  let size = 0
  for (const g of lastNames) {
    const bytes = encodeURIComponent(lastNameTerm(g)).length
    if (cur.length > 0 && size + ENCODED_COMMA_BYTES + bytes > MAX_REQUEST_ENCODED_BYTES) {
      chunks.push(cur)
      cur = []
      size = 0
    }
    size += (cur.length > 0 ? ENCODED_COMMA_BYTES : 0) + bytes
    cur.push(g)
  }
  if (cur.length > 0) chunks.push(cur)
  return chunks
}

type NameRow = MatchEmployeeRow & { first_name: string | null; last_name: string | null }

const hasRealAlias = (r: { linked_user_ids?: Array<string | null> | null }) => (r.linked_user_ids ?? []).some((x) => !!x)

/** Employees a name could belong to: no login, not offboarded, not office staff, not a placeholder, last name looking like one of `lastNames`
 *  (case, accents and punctuation aside; the caller's matchesName makes the final call). Pages every chunk to the end and throws on any error.
 *  `widePool` (the Unlinked office-staff hint only) keeps employees that already have a login, have left or are training-only office staff:
 *  still no placeholders. */
export async function findNameCandidates(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  supabase: any,
  lastNames: string[],
  { widePool = false }: { widePool?: boolean } = {},
): Promise<NameRow[]> {
  const excluded = `(${[...EMPLOYEE_TRAINING_ONLY_STATUSES, ...PERMANENT_OUT_STATUS_IN_LIST.slice(1, -1).split(',')].join(',')})`
  // selectAllInChunks cuts by a fixed count, so each size-packed request goes through it as its own single chunk.
  const batches = await Promise.all(packByEncodedSize(lastNames).map((chunk) => selectAllInChunks<NameRow>(
    chunk,
    (c) => {
      // Same disambiguated detachment embed as the claimed-code lookup.
      const q = supabase
        .from('employees')
        .select('id, guard_code, full_name, first_name, middle_name, last_name, suffix, employee_type, start_date, status, user_id, linked_user_ids, detachments:detachment_id(name)')
      return (widePool ? q.eq('is_placeholder', false) : q.is('user_id', null).eq('is_placeholder', false).not('status', 'in', excluded))
        .or(c.map(lastNameTerm).join(','))
    },
    { chunkSize: chunk.length },
  )))
  const rows = batches.flat()
  // No login means no primary AND no real alias: a legacy {NULL} array holds none (the link action counts logins the same way), which no
  // server-side filter can say. An employee matching terms in two chunks is read twice: counted once.
  const seen = new Set<string>()
  return rows.filter((r) => {
    if (seen.has(r.id) || (!widePool && hasRealAlias(r))) return false
    seen.add(r.id)
    return true
  })
}

type OfficeNameProfile = {
  id: string
  roles: readonly string[] | null | undefined
  profile_form_submitted_at?: string | null
  office_staff_claim?: boolean
  guard_code_input?: string | null
  first_name?: string | null
  last_name?: string | null
}

/** The Unlinked rows that ticked "I work at the head office" (no guard code), with the name they TYPED: the same bucket test as the page's Unlinked
 *  rows (form submitted, not an admin account, not the system actor, no employee holds the login). If they ticked it by mistake, a name match is the
 *  admin's only hint. Rows with a guard code are looked up by that code instead, never here. */
export function unlinkedOfficeNameInputs(
  profiles: readonly OfficeNameProfile[],
  loginIds: ReadonlySet<string>,
): Array<{ id: string; name: string }> {
  return profiles
    .filter((p) => !isSystemActor(p.id) && !isAdminAccount(p.roles) && !!p.profile_form_submitted_at && !!p.office_staff_claim && !p.guard_code_input?.trim() && !loginIds.has(p.id))
    .map((p) => ({ id: p.id, name: [p.first_name, p.last_name].map((x) => (x ?? '').trim()).filter(Boolean).join(' ') }))
    .filter((p) => p.name.includes(' '))
}

/** profile id -> its one name match, for the Pending rows that have a Google name. `unavailable` = the read failed (not "no match"). Never throws. */
export async function lookupPendingNameMatches(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  supabase: any,
  pending: ReadonlyArray<{ id: string; name: string | null }>,
): Promise<{ matches: Map<string, MatchEmployeeRow>; unavailable: boolean }> {
  const matches = new Map<string, MatchEmployeeRow>()
  const lastNames = [...new Set(pending.flatMap((p) => lastNameGuesses(p.name)))]
  if (lastNames.length === 0) return { matches, unavailable: false }
  try {
    const candidates = await findNameCandidates(supabase, lastNames)
    for (const p of pending) {
      // No guesses = its lookup was withheld (over-long name): the pool other profiles fetched is a partial set for it, so it gets no suggestion.
      if (lastNameGuesses(p.name).length === 0) continue
      const hit = findUniqueNameMatch(p.name, candidates)
      if (hit) matches.set(p.id, hit)
    }
    return { matches, unavailable: false }
  } catch (e) {
    console.error('[admin-users] name match lookup failed', { error: e })
    return { matches: new Map(), unavailable: true }
  }
}

/** An office-staff hint's employee, with how many distinct real logins (primary + real aliases) it already has, and how many OTHER employees in the
 *  wide pool, training-only office staff included, fit a similar name (the real person may be one of them). */
export type OfficeNameMatch = MatchEmployeeRow & { linked_login_count: number; namesake_count: number }

const loginCount = (r: MatchEmployeeRow): number => new Set([r.user_id, ...(r.linked_user_ids ?? [])].filter((x): x is string => !!x)).size

/** profile id -> its one name match, for the Unlinked office-staff rows (the name they typed). Searches a WIDER pool than the Pending lookup: an
 *  employee who already has a login or has left can be the one they are. The narrow pool (login-free, not permanently out) is tried first, so every
 *  hint the Pending-style lookup gives still comes out the same; only when that finds none is the whole wide pool tried. Training-only office staff
 *  are never the hint, only counted as namesakes. `unavailable` = the read failed (not "no match"). Never throws. */
export async function lookupOfficeNameMatches(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  supabase: any,
  officeNames: ReadonlyArray<{ id: string; name: string | null }>,
): Promise<{ matches: Map<string, OfficeNameMatch>; unavailable: boolean }> {
  const matches = new Map<string, OfficeNameMatch>()
  const lastNames = [...new Set(officeNames.flatMap((p) => lastNameGuesses(p.name)))]
  if (lastNames.length === 0) return { matches, unavailable: false }
  try {
    const wide = await findNameCandidates(supabase, lastNames, { widePool: true })
    const hintable = wide.filter((r) => !(EMPLOYEE_TRAINING_ONLY_STATUSES as readonly string[]).includes(r.status ?? ''))
    const narrow = hintable.filter((r) => !r.user_id && !hasRealAlias(r) && !isPermanentOutStatus(r.status))
    for (const p of officeNames) {
      // Withheld guesses (over-long name): the pool is partial for it, so no suggestion, same as the Pending lookup.
      if (lastNameGuesses(p.name).length === 0) continue
      const hit = findUniqueNameMatch(p.name, narrow) ?? findUniqueNameMatch(p.name, hintable)
      if (hit) {
        const namesakes = new Set(findNameMatches(p.name, wide).map((r) => r.id))
        namesakes.delete(hit.id)
        matches.set(p.id, { ...hit, linked_login_count: loginCount(hit), namesake_count: namesakes.size })
      }
    }
    return { matches, unavailable: false }
  } catch (e) {
    console.error('[admin-users] name match lookup failed', { error: e })
    return { matches: new Map(), unavailable: true }
  }
}
