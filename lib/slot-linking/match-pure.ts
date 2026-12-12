// Pure slot→employee matching. NO server imports — client-safe.
import { EMPLOYEE_INACTIVE_STATUSES } from '@/lib/employee-statuses'

// Tunables — exported so a threshold change is one number + its tests.
export const NAME_AGREE_THRESHOLD = 0.75
export const SUGGEST_MIN_SCORE = 0.3
export const MAX_CANDIDATES = 3
export const DUTY_WINDOW_DAYS = 90

export interface PoolEmployee {
  id: string
  full_name: string | null
  guard_code: string | null
  contact_number: string | null
  status: string
  detachment_id: string | null
}
export interface SlotInput {
  guardName: string | null
  guardPhone: string | null
  detachmentId: string | null
}
export interface CandidateEvidence {
  phoneMatch: boolean
  /** The slot phone matches no other employee in the pool. */
  phoneUnique: boolean
  /** The slot's typed phone also appears on a sibling slot under a different name — copy-paste noise. */
  phoneSuspect: boolean
  nameScore: number
  assignedInScope: boolean
  dutyDaysInScope: number
  /** Already linked as the group's reliever on a sibling branch's slot-5 row. */
  linkedRelieverInGroup: boolean
  /** Another linked slot row carries this same typed phone for this employee. */
  linkedSamePhone: boolean
}

/**
 * Cross-row evidence assembled by the loader. For a Group Reliever row
 * (slot 5) the scope is the whole store group — one reliever rotates across
 * its branches, so assignment/duty at ANY of them corroborates; for a line
 * slot it is just the slot's own branch.
 */
export interface SlotContext {
  scopeDetachmentIds: string[]
  linkedRelieverIds: ReadonlySet<string>
  linkedSamePhoneIds: ReadonlySet<string>
  phoneSuspect: boolean
}
export interface Candidate {
  employeeId: string
  fullName: string
  guardCode: string | null
  status: string
  linkable: boolean
  evidence: CandidateEvidence
  score: number
}
export type Tier = 'strong' | 'suggested' | 'none'

export function normalizePhone(raw: string | null | undefined): string | null {
  const digits = (raw ?? '').replace(/\D/g, '')
  return digits.length >= 10 ? digits.slice(-10) : null
}

// 9 real rows have a phone typed into the NAME field with guard_phone NULL.
export function slotPhoneOf(slot: SlotInput): string | null {
  return normalizePhone(slot.guardPhone) ?? normalizePhone(slot.guardName)
}

export function isLinkableStatus(status: string): boolean {
  return !(EMPLOYEE_INACTIVE_STATUSES as readonly string[]).includes(status)
}

const SUFFIXES = new Set(['JR', 'SR', 'II', 'III', 'IV'])

function stripAccents(s: string): string {
  return s.normalize('NFD').replace(/[\u0300-\u036f]/g, '')
}

// Tokenizes AND pulls out generational suffixes (JR/SR/II/III/IV) separately
// — they're stripped from the name tokens (so they never masquerade as a
// given/surname token) but kept as their own signal: two same-family
// candidates ("Cruz, Juan Jr." vs "Cruz, Juan Sr.") must never look identical.
function tokenizeWithSuffixes(raw: string): { tokens: string[]; suffixes: string[] } {
  const all = stripAccents(raw.toUpperCase())
    .replace(/[^A-Z]+/g, ' ')
    .split(' ')
    .filter(Boolean)
  const suffixes = all.filter((t) => SUFFIXES.has(t))
  const tokens = all.filter((t) => !SUFFIXES.has(t))
  // "LG" = lady-guard prefix, only meaningful as a leading marker
  if (tokens.length > 1 && tokens[0] === 'LG') tokens.shift()
  return { tokens, suffixes }
}

function tokenize(raw: string): string[] {
  return tokenizeWithSuffixes(raw).tokens
}

/**
 * Whether the typed name can support name matching at all. A bare phone
 * number typed into the name field (14 of the 17 live reliever rows) or a
 * blank yields no tokens — the row is phone-only and tierOf's nameless
 * strong path may apply.
 */
export function hasNameSignal(guardName: string | null): boolean {
  return !!guardName && tokenize(guardName).length > 0
}

interface ParsedName { surname: string[]; given: string[]; suffixes: string[] }

function parseWithComma(raw: string): ParsedName | null {
  const idx = raw.indexOf(',')
  if (idx < 0) return null
  const surnamePart = tokenizeWithSuffixes(raw.slice(0, idx))
  const givenPart = tokenizeWithSuffixes(raw.slice(idx + 1))
  return {
    surname: surnamePart.tokens,
    given: givenPart.tokens,
    suffixes: [...surnamePart.suffixes, ...givenPart.suffixes],
  }
}

/** Parses a full name (comma or no-comma) into a single canonical interpretation. */
function parseFullName(raw: string | null): ParsedName {
  if (!raw) return { surname: [], given: [], suffixes: [] }
  const comma = parseWithComma(raw)
  if (comma) return comma
  const { tokens, suffixes } = tokenizeWithSuffixes(raw)
  return { surname: [tokens[0] ?? ''], given: tokens.slice(1), suffixes }
}

/**
 * A typed slot name is ambiguous (surname-first? given-first? two-token
 * surname?) — return every plausible interpretation, all sharing the same
 * suffix set (suffixes are a property of the whole name, not of where we
 * guessed the surname/given split falls).
 */
function slotInterpretations(slotName: string): ParsedName[] {
  const slotComma = parseWithComma(slotName)
  if (slotComma) return [slotComma]
  const { tokens, suffixes } = tokenizeWithSuffixes(slotName)
  if (tokens.length === 0) return []
  const interpretations: ParsedName[] = []
  // "Dinono Guguce" — surname first
  interpretations.push({ surname: [tokens[0]], given: tokens.slice(1), suffixes })
  // "Zelvano D. Bakelo" — surname last
  if (tokens.length > 1) {
    interpretations.push({ surname: [tokens[tokens.length - 1]], given: tokens.slice(0, -1), suffixes })
  }
  if (tokens.length > 2) {
    // "De Vorisa Alene" — two-token surname first
    interpretations.push({ surname: tokens.slice(0, 2), given: tokens.slice(2), suffixes })
    // "Alene De Vorisa" — given first, two-token trailing surname
    interpretations.push({ surname: tokens.slice(-2), given: tokens.slice(0, -2), suffixes })
  }
  return interpretations
}

function levenshtein(a: string, b: string): number {
  const m = a.length, n = b.length
  const row = Array.from({ length: n + 1 }, (_, j) => j)
  for (let i = 1; i <= m; i++) {
    let prev = row[0]
    row[0] = i
    for (let j = 1; j <= n; j++) {
      const tmp = row[j]
      row[j] = Math.min(row[j] + 1, row[j - 1] + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1))
      prev = tmp
    }
  }
  return row[n]
}

function surnameMatches(a: string[], b: string[]): boolean {
  const sa = a.join(''), sb = b.join('')
  if (!sa || !sb) return false
  if (sa === sb) return true
  const budget = Math.min(sa.length, sb.length) >= 5 ? 2 : Math.min(sa.length, sb.length) === 4 ? 1 : 0
  return budget > 0 && levenshtein(sa, sb) <= budget
}

function tokenMatch(a: string, b: string): boolean {
  if (a === b) return true
  // initial-awareness: "V" matches "VILLARIAS", "D" matches "DANTE"
  if (a.length === 1) return b.startsWith(a)
  if (b.length === 1) return a.startsWith(b)
  return false
}

// Given-name lists are 1-3 tokens, so an exhaustive backtracking search over
// the bipartite match is cheap and — unlike a single greedy left-to-right
// pass — always finds the true maximum. Greedy is order-dependent: slot
// ["J","JOHN"] vs employee ["JOHN","JAMES"] greedily consumes "JOHN" on the
// "J" token (an initial match) and then fails to place "JOHN", scoring 0.5
// when the correct assignment (J→JAMES, JOHN→JOHN) is a full match.
function maxGivenMatching(short: string[], long: string[]): number {
  const usedLong = new Array(long.length).fill(false)
  function backtrack(i: number): number {
    if (i === short.length) return 0
    let best = backtrack(i + 1) // leave short[i] unmatched
    for (let j = 0; j < long.length; j++) {
      if (usedLong[j] || !tokenMatch(short[i], long[j])) continue
      usedLong[j] = true
      const withMatch = 1 + backtrack(i + 1)
      usedLong[j] = false
      if (withMatch > best) best = withMatch
    }
    return best
  }
  return backtrack(0)
}

function givenScore(a: string[], b: string[]): number {
  if (a.length === 0 || b.length === 0) return 0
  const [short, long] = a.length <= b.length ? [a, b] : [b, a]
  return maxGivenMatching(short, long) / short.length
}

function sameSuffixSet(a: string[], b: string[]): boolean {
  const sa = [...new Set(a)].sort().join(',')
  const sb = [...new Set(b)].sort().join(',')
  return sa === sb
}

function scorePair(slotParsed: ParsedName, empParsed: ParsedName): number {
  const s = surnameMatches(slotParsed.surname, empParsed.surname) ? 0.6 : 0
  const raw = s + 0.4 * givenScore(slotParsed.given, empParsed.given)
  // Both sides carry a generational suffix and they disagree (JR vs SR,
  // II vs III, ...) — that's a different-person signal (family members
  // sharing a phone/name are the exact false-positive this guards
  // against), so cap below the strong-tier threshold regardless of how
  // well the rest of the name matches. Suffix-on-one-side-only (most DB
  // records have none) is not evidence of anything and is unaffected.
  if (slotParsed.suffixes.length > 0 && empParsed.suffixes.length > 0 && !sameSuffixSet(slotParsed.suffixes, empParsed.suffixes)) {
    return Math.min(raw, 0.5)
  }
  return raw
}

/** 0..1 agreement between a typed slot name and an employee full_name. */
export function nameAgreement(slotName: string | null, empFullName: string | null): number {
  if (!slotName || !empFullName) return 0
  const empParsed = parseFullName(empFullName)
  const interpretations = slotInterpretations(slotName)
  if (interpretations.length === 0) return 0
  return Math.max(...interpretations.map((p) => scorePair(p, empParsed)))
}

/** Pool employees with their name parsed once — reused across every slot in a run. */
export interface PreparedEmployee {
  emp: PoolEmployee
  parsed: ParsedName
  normPhone: string | null
}

// nameAgreement re-tokenizes empFullName on every call; at pool scale
// (~11k employees × ~100 slots) that's ~1.1M re-tokenizations. Parse each
// employee's name once up front and reuse it across every slot in the run.
export function preparePool(pool: PoolEmployee[]): PreparedEmployee[] {
  return pool.map((emp) => ({
    emp,
    parsed: parseFullName(emp.full_name),
    normPhone: normalizePhone(emp.contact_number),
  }))
}

/**
 * dutyDays key = `${employeeId}:${detachmentId}` → days present in the window.
 *
 * Note: a row appearing here is not itself a plausibility verdict — the
 * per-employee filter only requires *some* weak evidence (phone OR a loose
 * name match OR placement), so `buildCandidates` can return a non-empty list
 * for a slot whose `tierOf(...)` is still `'none'`. Presence in the list
 * means "worth showing as a candidate," not "worth auto-linking."
 */
export function buildCandidates(
  slot: SlotInput,
  pool: PreparedEmployee[],
  dutyDays: Map<string, number>,
  context?: SlotContext,
): Candidate[] {
  const phone = slotPhoneOf(slot)
  const slotInterps = slot.guardName ? slotInterpretations(slot.guardName) : []
  const scope = context?.scopeDetachmentIds ?? (slot.detachmentId ? [slot.detachmentId] : [])
  const phoneSuspect = context?.phoneSuspect ?? false
  const out: Candidate[] = []
  let phoneMatchCount = 0
  for (const { emp: e, parsed, normPhone } of pool) {
    const phoneMatch = phone != null && normPhone === phone
    if (phoneMatch) phoneMatchCount++
    const nameScore = slotInterps.length === 0
      ? 0
      : Math.max(...slotInterps.map((p) => scorePair(p, parsed)))
    const assignedInScope = e.detachment_id != null && scope.includes(e.detachment_id)
    const linkedRelieverInGroup = context?.linkedRelieverIds.has(e.id) ?? false
    const linkedSamePhone = context?.linkedSamePhoneIds.has(e.id) ?? false
    if (!phoneMatch && nameScore < 0.5 && !(assignedInScope && nameScore >= 0.3) && !linkedRelieverInGroup) continue
    let dutyDaysInScope = 0
    for (const detId of scope) dutyDaysInScope += dutyDays.get(`${e.id}:${detId}`) ?? 0
    const score =
      // A suspect phone was copied from a slot naming somebody else — it must
      // not outweigh a real name match on the person the row actually names.
      (phoneMatch ? (phoneSuspect ? 0.2 : 0.5) : 0) +
      0.3 * nameScore +
      (assignedInScope ? 0.1 : 0) +
      0.1 * Math.min(dutyDaysInScope, 20) / 20 +
      (linkedRelieverInGroup ? 0.3 : 0) +
      (linkedSamePhone ? 0.15 : 0)
    out.push({
      employeeId: e.id,
      fullName: e.full_name ?? '(no name)',
      guardCode: e.guard_code,
      status: e.status,
      linkable: isLinkableStatus(e.status),
      evidence: {
        phoneMatch, phoneUnique: false, phoneSuspect: phoneMatch && phoneSuspect,
        nameScore, assignedInScope, dutyDaysInScope, linkedRelieverInGroup, linkedSamePhone,
      },
      score,
    })
  }
  if (phoneMatchCount === 1) {
    for (const c of out) if (c.evidence.phoneMatch) c.evidence.phoneUnique = true
  }
  // Strongest evidence first; active above terminal only at equal evidence.
  // Linkable-first sorting let three weak fuzzy-name actives slice out a
  // resigned record with a decisive phone+name match (live: "Sebami Vosemi"
  // @ Store 111) — the admin must SEE that the typed person is real but
  // has left. tierOf refuses 'strong' whenever the top candidate is blocked,
  // so a departed record outscoring every active is exactly the row that
  // should not be one-clicked.
  out.sort((a, b) => b.score - a.score || Number(b.linkable) - Number(a.linkable))
  return out.slice(0, MAX_CANDIDATES)
}

export function tierOf(candidates: Candidate[], opts?: { hasNameSignal?: boolean }): Tier {
  const top = candidates[0]
  if (top && top.linkable && top.evidence.phoneMatch && top.evidence.nameScore >= NAME_AGREE_THRESHOLD) {
    return 'strong'
  }
  // Nameless rows (a bare phone in the slot) can never clear the name
  // threshold, yet a phone matching exactly one linkable employee — backed by
  // presence in the slot's scope or by an existing link with this same phone —
  // identifies the person as reliably as a name+phone row does. Live check
  // 2026-08-25: all 60+ already-linked reliever rows agree phone↔employee.
  if (
    opts?.hasNameSignal === false &&
    top && top.linkable &&
    top.evidence.phoneMatch && top.evidence.phoneUnique && !top.evidence.phoneSuspect &&
    (top.evidence.assignedInScope || top.evidence.dutyDaysInScope > 0 ||
      top.evidence.linkedRelieverInGroup || top.evidence.linkedSamePhone)
  ) {
    return 'strong'
  }
  if (candidates.some((c) => c.score >= SUGGEST_MIN_SCORE)) return 'suggested'
  return 'none'
}
