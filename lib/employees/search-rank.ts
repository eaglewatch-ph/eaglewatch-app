// Pure relevance ranking for the employee masterlist search. No React/Supabase.
//
// The list page fetches the lightweight candidate rows (already filtered by
// lib/employees/search-filter.ts), ranks them here, slices the page, and only
// then hydrates that page's full rows. Order, best first:
//   1. exact-code region: a raw token equals guard_code (case-insensitive) or
//      an element of previous_guard_codes (case-sensitive, like the filter)
//   2. status tier: Active, In Process, Temporarily Inactive, Permanently
//      Inactive (statuses outside every tier — the office cohort — rank Active)
//   3. match quality on the folded, lower-cased "Last, First M." name:
//      surname whole-word > given/middle whole-word > surname prefix > other
//      substring; several tokens use the best token's score, ties broken by
//      how many tokens are whole-word hits
//   4. full_name, then id (total order — OFFSET paging and re-renders are stable)
import { foldAccents } from '@/lib/text/unaccent'
import { tierForStatus, type EmployeeTierId } from '@/lib/employees/tiers'
import { isCodeShaped } from '@/lib/employees/search-filter'

/** Most candidate rows ranked in memory; above this the list falls back to A–Z. */
export const RANK_CAP = 1500

/** True when a candidate fetch (read with maxRows RANK_CAP + 1) is small enough to rank in memory. */
export function withinRankCap(fetchedRows: number): boolean {
  return fetchedRows <= RANK_CAP
}

export const RANK_FALLBACK_HINT =
  'Showing A–Z — type more of the name to rank by best match and status'

export type RankInput = {
  id: string
  full_name: string | null
  full_name_unaccent?: string | null
  guard_code: string | null
  previous_guard_codes: string[] | null
  status: string
}

export type RankedRow<T extends RankInput = RankInput> = {
  row: T
  exact: boolean
  /** 0 Active (and untiered) · 1 In Process · 2 Temporarily Inactive · 3 Permanently Inactive */
  tier: 0 | 1 | 2 | 3
  /** 4 surname word · 3 given/middle word · 2 surname prefix · 1 substring · 0 code-only */
  score: number
  /** How many tokens hit a whole word (score ≥ 3). */
  whole: number
}

const TIER_RANK: Record<EmployeeTierId, 0 | 1 | 2 | 3> = {
  active: 0, in_process: 1, temp_inactive: 2, perm_inactive: 3,
}

export function tierRank(status: string): 0 | 1 | 2 | 3 {
  const t = tierForStatus(status)
  return t ? TIER_RANK[t] : 0
}

const WORD_SPLIT = /[^\p{L}\p{N}]+/u
const words = (s: string): string[] => s.split(WORD_SPLIT).filter(Boolean)

function isExact(row: RankInput, tokens: readonly string[]): boolean {
  const code = row.guard_code?.toLowerCase() ?? null
  const prev = row.previous_guard_codes ?? []
  return tokens.some((t) =>
    (code !== null && code === t.toLowerCase()) || (isCodeShaped(t) && prev.includes(t)))
}

function scoreOf(row: RankInput, tokens: readonly string[]): { score: number; whole: number } {
  const folded = (row.full_name_unaccent ?? foldAccents(row.full_name ?? '')).toLowerCase()
  const comma = folded.indexOf(',')
  const surname = comma === -1 ? folded : folded.slice(0, comma)
  const given = comma === -1 ? '' : folded.slice(comma + 1)
  const surnameWords = words(surname)
  const givenWords = words(given)
  let best = 0
  let whole = 0
  for (const raw of tokens) {
    const t = foldAccents(raw).toLowerCase()
    let s = 0
    if (surnameWords.includes(t)) s = 4
    else if (givenWords.includes(t)) s = 3
    else if (surnameWords.some((w) => w.startsWith(t))) s = 2
    else if (folded.includes(t)) s = 1
    if (s >= 3) whole++
    if (s > best) best = s
  }
  return { score: best, whole }
}

function cmpText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

export function compareRanked<T extends RankInput>(a: RankedRow<T>, b: RankedRow<T>): number {
  if (a.exact !== b.exact) return a.exact ? -1 : 1
  if (a.tier !== b.tier) return a.tier - b.tier
  if (a.score !== b.score) return b.score - a.score
  if (a.whole !== b.whole) return b.whole - a.whole
  const byName = cmpText(a.row.full_name ?? '', b.row.full_name ?? '')
  if (byName !== 0) return byName
  return cmpText(a.row.id, b.row.id)
}

/** Rank candidate rows for RAW search tokens (see tokenizeEmployeeSearchRaw). */
export function rankEmployees<T extends RankInput>(rows: readonly T[], rawTokens: readonly string[]): RankedRow<T>[] {
  const out: RankedRow<T>[] = rows.map((row) => ({
    row,
    exact: isExact(row, rawTokens),
    tier: tierRank(row.status),
    ...scoreOf(row, rawTokens),
  }))
  return out.sort(compareRanked)
}

/** Keep only the ranked rows whose status is in `statusIn` (null = all). Order preserved. */
export function filterRankedByStatus<T extends RankInput>(
  ranked: readonly RankedRow<T>[],
  statusIn: readonly string[] | null,
): RankedRow<T>[] {
  return statusIn ? ranked.filter((r) => statusIn.includes(r.row.status)) : [...ranked]
}

export type RankedPageRow<T extends RankInput = RankInput> = {
  row: T
  /** An "Exact code match" label row sits above this row. */
  exactLabel: boolean
  /** A terminal divider row sits above this row; carries the whole-result count. */
  terminalDivider: number | null
  /** Show this row greyed: its OWN status is Permanently Inactive. */
  muted: boolean
}

/**
 * Slice one page of a ranked list and compute the region markers.
 *
 * `regions: false` (grouped mode — the tier section headers already do the
 * job) keeps rows plain. With regions:
 *   - the exact-code region gets a label above its first row, repeated at the
 *     top of any page that starts inside it;
 *   - the Permanently Inactive block that follows it (non-exact rows only) gets
 *     a divider above its first row, repeated at the top of a page that starts
 *     inside the block, with N = the whole-result size of that block. Skipped
 *     when nothing precedes the block (a list of only resigned/dismissed
 *     matches needs no divider);
 *   - muting follows each row's own status, never its region.
 */
export function pageOfRanked<T extends RankInput>(
  ranked: readonly RankedRow<T>[],
  page: number,
  perPage: number,
  opts: { regions: boolean },
): { total: number; rows: RankedPageRow<T>[] } {
  const from = (Math.max(1, page) - 1) * perPage
  const slice = ranked.slice(from, from + perPage)
  if (!opts.regions) {
    return { total: ranked.length, rows: slice.map((r) => ({ row: r.row, exactLabel: false, terminalDivider: null, muted: false })) }
  }
  const inTerminalBlock = (r: RankedRow<T>) => !r.exact && r.tier === 3
  const blockStart = ranked.findIndex(inTerminalBlock)
  const blockSize = blockStart === -1 ? 0 : ranked.filter(inTerminalBlock).length
  const rows = slice.map((r, i) => {
    const abs = from + i
    const prev = abs === 0 ? null : ranked[abs - 1]
    return {
      row: r.row,
      exactLabel: r.exact && (i === 0 || !prev!.exact),
      terminalDivider: inTerminalBlock(r) && blockStart > 0 && (i === 0 || !inTerminalBlock(prev!)) ? blockSize : null,
      muted: r.tier === 3,
    }
  })
  return { total: ranked.length, rows }
}
