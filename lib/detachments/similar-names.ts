// Near-duplicate detachment detection for the Add / Edit Detachment form.
//
// Why this exists: the masterlist has grown to 638 sites across 82 clients, and
// the same physical store can get entered twice under slightly different names
// ("McDonald's Zorvak Mart" vs "McDo Zorvak Mart"). The second row then
// shadows the first — sound-offs, DTR rows and roster snapshots split across
// two ids, and nobody notices until a manhour reconciliation comes up short.
//
// Why it WARNS instead of blocking: near-identical names are usually
// legitimate. The fleet genuinely contains "Mcdo Zhovek" (Quezon City),
// "McDo Zhovek Road Caloocan" and "McDo Zhovek Qurvax" as three
// distinct sites ~1–10 km apart. A hard block on name similarity would have
// rejected two valid rows. Only the strictest tier (identical after
// normalisation, same client) is treated as confirm-worthy.
//
// Calibrated against the live masterlist (638 rows, 2026-08-13):
//  - `duplicate` tier matches exactly ONE existing pair — the Cabanatuan pair
//    above, which is a real duplicate. Zero false positives.
//  - Proximity ALONE is useless: 96 same-client pairs sit within 500 m, nearly
//    all legitimately distinct (Foot Locker vs Planet Sports in one mall,
//    Celadon Tower 1/2/3, Accenture Cybergate One/Two). Mall geocodes collapse
//    to a shared centroid, so distance only earns its keep as a tie-breaker on
//    top of name similarity — never on its own.
//  - 2026-10-08 (649 rows): "extra words, same spot" adds 4 pairs (Tuguegarao
//    twin, Skechers Tacloban/North Abucay, two roving pairs — the latter removed
//    by the roving qualifier).
//
// Pure core is unit-tested; the DB loader at the bottom is a thin select.

import { haversineKm } from '@/lib/geo/haversine'

/** Brand spellings that refer to the same chain. Applied before tokenising so
 *  "McDonald's Zorvak Mart" and "McDo Zorvak Mart" normalise identically. */
const BRAND_ALIASES: [RegExp, string][] = [
  [/\bmc\s*donald'?s?\b/g, 'mcdo'],
  [/\bmc\s+do\b/g, 'mcdo'],
  [/\bst\b/g, 'santo'],
  [/\bsta\b/g, 'santa'],
]

/**
 * Tokens that DISCRIMINATE between two otherwise-identical names. Learned from
 * the live data: "Celadon Tower 1/2/3", "Accenture Cybergate One/Two",
 * "Omega 36th/37th/39th Site" are all distinct sites whose names differ by a
 * single numeral. Two names carrying DIFFERENT discriminators are never a
 * duplicate, however similar the rest of the string is.
 */
const WORD_NUMERALS = new Set([
  'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten',
])

/**
 * Qualifier tokens that mark a separate contract or scope at the same address —
 * an ADHOC augmentation crew is not a duplicate of the base site. Same rule as
 * numerals: present on one side only ⇒ deliberately distinct. `roving` marks a
 * mobile post covering a fixed store (`McDo Roving - Lagro / Belast` vs
 * `McDo Lagro`) — a separate post, never a re-entry.
 */
export const SCOPE_QUALIFIERS = new Set([
  'adhoc', 'augmentation', 'annex', 'unguarded', 'ub', 'temp', 'temporary', 'roving',
])

/**
 * Filipino locality qualifiers meaning "the town proper" — `Mcdo Kvethon` (a
 * highway branch) vs `McDo Kvethon Bayan` (the plaza branch) are two stores in
 * one municipality. Treated exactly like a scope qualifier: present on one
 * side only ⇒ deliberately distinct. Safe because no re-entry of a site has
 * ever differed from the original by *only* the word "bayan"/"poblacion".
 */
const LOCALITY_QUALIFIERS = new Set(['bayan', 'poblacion'])

/**
 * Administrative place names — provinces, cities and municipalities — used to
 * tell "different branch" apart from "same site entered twice".
 *
 * Deliberately restricted to ADMINISTRATIVE names. District, barangay, road
 * and mall-brand tokens are excluded, and `ayala` most of all: it appears in
 * 19 site names as a mall brand ("Ayala Malls"), and treating it as a place
 * would have suppressed `Mcdo Fairview Ayala Terraces` vs
 * `Mcdo Fairview Terraces` — the single clearest real duplicate in the
 * 2026-08-14 audit of all 19 flagged pairs.
 *
 * Calibrated against the live masterlist (638 rows). Adding a name here can
 * only ever REMOVE a warning, so keep it to names that unambiguously denote a
 * locality in this fleet's naming.
 */
const PLACE_NAMES = new Set([
  // Provinces
  'abra', 'albay', 'antique', 'apayao', 'aurora', 'basilan', 'bataan', 'batanes',
  'batangas', 'benguet', 'biliran', 'bohol', 'bukidnon', 'bulacan', 'cagayan',
  'camiguin', 'capiz', 'catanduanes', 'cavite', 'cebu', 'guimaras', 'ifugao',
  'ilocos', 'iloilo', 'isabela', 'kalinga', 'laguna', 'lanao', 'leyte',
  'maguindanao', 'marinduque', 'masbate', 'mindoro', 'misamis',
  'negros', 'palawan', 'pampanga', 'pangasinan', 'quirino', 'rizal', 'romblon',
  'samar', 'sarangani', 'siquijor', 'sorsogon', 'sulu', 'surigao',
  'tarlac', 'tawi', 'zambales', 'zamboanga',
  // Cities / municipalities that appear in this fleet's site names
  'alaminos', 'angeles', 'antipolo', 'bacolod', 'bacoor', 'baguio', 'baliuag',
  'bocaue', 'butuan', 'cabanatuan', 'cainta', 'calamba', 'caloocan', 'candaba',
  'dagupan', 'dasmarinas', 'davao', 'gapan', 'gerona', 'guagua', 'imus',
  'lipa', 'lucena', 'mabalacat', 'makati', 'malabon', 'malolos', 'mandaluyong',
  'mandaue', 'manila', 'marikina', 'meycauayan', 'muntinlupa', 'navotas',
  'olongapo', 'ormoc', 'paranaque', 'pasay', 'pasig', 'plaridel', 'porac',
  'pulilan', 'roxas', 'santiago', 'silang', 'taguig', 'tacloban',
  'tagaytay', 'talavera', 'tanauan', 'valenzuela',
])

export function normalizeDetachmentName(raw: string): string {
  let s = (raw ?? '').toLowerCase()
  s = s.replace(/[‘’ʼ]/g, "'") // curly apostrophes → ASCII
  for (const [re, to] of BRAND_ALIASES) s = s.replace(re, to)
  s = s.replace(/[^a-z0-9]+/g, ' ')
  return s.trim().replace(/\s+/g, ' ')
}

export function tokenize(raw: string): string[] {
  const n = normalizeDetachmentName(raw)
  return n.length === 0 ? [] : n.split(' ')
}

/** Folds a numeral token onto one digit string: bare digits and ordinals ("36th" -> "36") and word
 *  numerals ("two" -> "2"). Any other token comes back unchanged. */
export function normalizeNumeralToken(t: string): string {
  if (/^\d+(st|nd|rd|th)?$/.test(t)) return t.replace(/(st|nd|rd|th)$/, '')
  if (WORD_NUMERALS.has(t)) return String([...WORD_NUMERALS].indexOf(t) + 1)
  return t
}

/** The discriminator set for a name: bare numbers, ordinals (36th), word
 *  numerals, and scope qualifiers. Order-insensitive. */
export function discriminators(tokens: string[]): Set<string> {
  const out = new Set<string>()
  for (const t of tokens) {
    if (/^\d+(st|nd|rd|th)?$/.test(t) || WORD_NUMERALS.has(t)) out.add(normalizeNumeralToken(t))
    else if (SCOPE_QUALIFIERS.has(t)) out.add(t)
    else if (LOCALITY_QUALIFIERS.has(t)) out.add(t)
  }
  return out
}

/** The administrative place names a site name mentions. Order-insensitive. */
export function placeTokens(tokens: string[]): Set<string> {
  const out = new Set<string>()
  for (const t of tokens) if (PLACE_NAMES.has(t)) out.add(t)
  return out
}

/**
 * True when each side names a locality the other does not — "Roving (Region 3)
 * - Pampanga" vs "- Tarlac". That is a deliberate distinction, never a
 * re-entry.
 *
 * Requires the conflict to be MUTUAL, which is the whole safety property. A
 * merely *missing* place name must not suppress, because "same name plus one
 * extra word" is exactly how a duplicate gets entered — `Mcdo Fairview Ayala
 * Terraces` vs `Mcdo Fairview Terraces`, the real duplicate the 2026-08-14
 * audit found. Under mutual-conflict semantics a name that simply omits the
 * city ("McDo Zorvak Mart" vs "McDo Zorvak Mart Nueva Ecija") still gets
 * flagged, which is the behaviour we want.
 */
export function conflictingPlaces(a: Set<string>, b: Set<string>): boolean {
  let aOnly = false
  let bOnly = false
  for (const p of a) if (!b.has(p)) aOnly = true
  for (const p of b) if (!a.has(p)) bOnly = true
  return aOnly && bOnly
}

function setsEqual(a: Set<string>, b: Set<string>): boolean {
  if (a.size !== b.size) return false
  for (const v of a) if (!b.has(v)) return false
  return true
}

/** Sørensen–Dice over token SETS: 2|A∩B| / (|A|+|B|). Chosen over edit distance
 *  because these names are word salads where token order varies freely
 *  ("Robinsons Place Planet Sports Tacloban" vs "Planet Sports Robinsons"). */
export function nameSimilarity(a: string, b: string): number {
  const A = new Set(tokenize(a))
  const B = new Set(tokenize(b))
  if (A.size === 0 || B.size === 0) return 0
  let shared = 0
  for (const t of A) if (B.has(t)) shared++
  return (2 * shared) / (A.size + B.size)
}

export type SimilarTier = 'duplicate' | 'possible'

/** Dice score at or above which a same-client pair is worth a look. 0.8 keeps
 *  "Mcdo Zhovek" vs "McDo Zhovek Qurvax" (0.80) in view while
 *  leaving "McDo Zhovek Road Caloocan" (0.67) out. */
export const POSSIBLE_MIN_SCORE = 0.8

/** Distance under which two same-client sites are close enough that a similar
 *  name is more likely a re-entry than a neighbouring branch. Advisory only —
 *  a mall centroid puts unrelated tenants at 0 km, so this never stands alone. */
export const NEARBY_KM = 0.5

/** Distance beyond which a similar name is almost certainly a different branch
 *  on the same road, not a re-entry. Calibrated on the live pairs this rule
 *  discards: "McDo Zhorak Junction" vs "Mcdo Zhorak Junction Tarlac" (14 km) and
 *  "McDo Savano Quvrik" vs "Mcdo Savano Quvrik" (19 km). Applies only to the
 *  `possible` tier and only when BOTH sides are geocoded — an identical name
 *  still warrants a look however far apart it sits. */
export const FAR_KM = 5

export type DetachmentNameCandidate = {
  id: string
  name: string
  status: string
  city: string | null
  client_id: string | null
  latitude: number | null
  longitude: number | null
}

export type SimilarDetachment = {
  id: string
  name: string
  status: string
  city: string | null
  tier: SimilarTier
  score: number
  /** Kilometres to the candidate, or null when either side lacks coordinates
   *  (52% of the masterlist is ungeocoded, so null is the common case). */
  distanceKm: number | null
  reason: string
}

export type SimilarNameInput = {
  name: string
  clientId: string | null
  /** Excluded from results so an edit never flags the row being edited. */
  excludeId?: string | null
  latitude?: number | null
  longitude?: number | null
}

/** True when one token SET is a strict subset of the other — "same name plus
 *  extra words". Order-insensitive; equal sets and empty sides are false. */
export function isStrictTokenSubset(a: string[], b: string[]): boolean {
  const A = new Set(a)
  const B = new Set(b)
  const [small, large] = A.size <= B.size ? [A, B] : [B, A]
  if (small.size === 0 || small.size === large.size) return false
  for (const t of small) if (!large.has(t)) return false
  return true
}

/**
 * PURE: rank existing detachments that look like re-entries of `input`.
 *
 * Only same-client pairs are considered — a "Foot Locker Trinoma" under Planet
 * Sports and a "McDo Trinoma" under McDonald's share a mall, not an identity,
 * and cross-client name collisions in this fleet are all coincidental.
 *
 * Returns highest-confidence first, `duplicate` tier always ahead of `possible`.
 * `possible` also covers "same name plus extra words" within NEARBY_KM (both geocoded).
 */
export function findSimilarDetachments(
  candidates: DetachmentNameCandidate[],
  input: SimilarNameInput,
): SimilarDetachment[] {
  const normSelf = normalizeDetachmentName(input.name)
  if (normSelf.length === 0) return []
  const selfTokens = tokenize(input.name)
  const selfDisc = discriminators(selfTokens)
  const selfPlaces = placeTokens(selfTokens)

  const out: SimilarDetachment[] = []
  for (const c of candidates) {
    if (input.excludeId && c.id === input.excludeId) continue
    // Cross-client comparison is pure noise in this fleet — see doc comment.
    if (!input.clientId || c.client_id !== input.clientId) continue

    const normOther = normalizeDetachmentName(c.name)
    if (normOther.length === 0) continue

    const distanceKm =
      input.latitude != null && input.longitude != null &&
      c.latitude != null && c.longitude != null
        ? haversineKm(input.latitude, input.longitude, c.latitude, c.longitude)
        : null

    // A differing discriminator is a deliberate distinction (Tower 1 vs Tower
    // 2, base site vs ADHOC crew) — suppress regardless of string similarity.
    const sameDiscriminators = setsEqual(selfDisc, discriminators(tokenize(c.name)))

    if (normOther === normSelf && sameDiscriminators) {
      out.push({
        id: c.id, name: c.name, status: c.status, city: c.city,
        tier: 'duplicate', score: 1, distanceKm,
        reason: 'Same name after ignoring spelling and punctuation',
      })
      continue
    }

    if (!sameDiscriminators) continue
    // Two different localities ⇒ different branches. Only reachable on the
    // `possible` path: the `duplicate` tier above requires the normalised
    // strings to be equal, which makes conflicting place tokens impossible.
    if (conflictingPlaces(selfPlaces, placeTokens(tokenize(c.name)))) continue
    const score = nameSimilarity(input.name, c.name)
    // Known to be far apart ⇒ a different branch, not a re-entry.
    if (distanceKm != null && distanceKm > FAR_KM) continue
    const near = distanceKm != null && distanceKm <= NEARBY_KM

    if (score >= POSSIBLE_MIN_SCORE) {
      out.push({
        id: c.id, name: c.name, status: c.status, city: c.city,
        tier: 'possible', score, distanceKm,
        reason: near
          ? `Very similar name, and ${formatDistance(distanceKm!)} away`
          : 'Very similar name',
      })
      continue
    }

    // "Same name plus extra words, same spot": the shape Dice under-scores —
    // `Planet Sports Robinsons Plaza Tuguegarao` vs `Planet Sports Tuguegarao`
    // is 0.75 at the same pin (the 2026-10-08 twin). Requires BOTH pins within
    // NEARBY_KM: half the masterlist is ungeocoded, and a name-only subset rule
    // would flag every "<brand> <city>" against every "<brand> <mall> <city>".
    if (near && isStrictTokenSubset(selfTokens, tokenize(c.name))) {
      out.push({
        id: c.id, name: c.name, status: c.status, city: c.city,
        tier: 'possible', score, distanceKm,
        reason: `Same name plus extra words, ${formatDistance(distanceKm!)} away`,
      })
    }
  }

  return out.sort((a, b) => {
    if (a.tier !== b.tier) return a.tier === 'duplicate' ? -1 : 1
    if (b.score !== a.score) return b.score - a.score
    // Closer first; unknown distance last, so actionable rows lead.
    const da = a.distanceKm ?? Number.POSITIVE_INFINITY
    const db = b.distanceKm ?? Number.POSITIVE_INFINITY
    return da - db
  })
}

export type DuplicatePair = {
  /** Lower id (string compare) — the pair's canonical order, matching the
   *  dismissals table's CHECK (detachment_a_id < detachment_b_id). */
  aId: string
  bId: string
  tier: SimilarTier
  score: number
  distanceKm: number | null
  reason: string
}

/**
 * PURE: every same-client look-alike pair in `rows`, each unordered pair once.
 * The matcher is symmetric, so the first sighting of a pair is kept.
 * Sorted: `duplicate` tier first, then score desc, then aId, then bId.
 */
export function findDuplicatePairs(rows: DetachmentNameCandidate[]): DuplicatePair[] {
  const byClient = new Map<string, DetachmentNameCandidate[]>()
  for (const r of rows) {
    if (!r.client_id) continue
    const list = byClient.get(r.client_id)
    if (list) list.push(r)
    else byClient.set(r.client_id, [r])
  }
  const seen = new Map<string, DuplicatePair>()
  for (const group of byClient.values()) {
    for (const r of group) {
      const matches = findSimilarDetachments(group, {
        name: r.name, clientId: r.client_id, excludeId: r.id,
        latitude: r.latitude, longitude: r.longitude,
      })
      for (const m of matches) {
        const [aId, bId] = r.id < m.id ? [r.id, m.id] : [m.id, r.id]
        const key = `${aId}|${bId}`
        if (!seen.has(key)) {
          seen.set(key, { aId, bId, tier: m.tier, score: m.score, distanceKm: m.distanceKm, reason: m.reason })
        }
      }
    }
  }
  return [...seen.values()].sort((x, y) => {
    if (x.tier !== y.tier) return x.tier === 'duplicate' ? -1 : 1
    if (y.score !== x.score) return y.score - x.score
    if (x.aId !== y.aId) return x.aId < y.aId ? -1 : 1
    return x.bId < y.bId ? -1 : x.bId > y.bId ? 1 : 0
  })
}

/** "120 m" under a kilometre, else "1.4 km". Display-only. */
export function formatDistance(km: number): string {
  return km < 1 ? `${Math.round(km * 1000)} m` : `${km.toFixed(1)} km`
}

/** True when the set contains a confirm-worthy match (drives the soft block). */
export function hasConfirmedDuplicate(matches: SimilarDetachment[]): boolean {
  return matches.some((m) => m.tier === 'duplicate')
}

/** Message for the create/update soft block. `names` are the colliding sites. */
export function duplicateBlockMessage(names: string[]): string {
  const list = names.map((n) => `"${n}"`).join(', ')
  return `A site under this client is already named ${list}. If this really is a separate site, tick "Save anyway" and submit again.`
}

/**
 * PURE decision for the create/update soft block: the error to return, or null
 * to let the write proceed.
 *
 * Lives here rather than in the server action so the whole rule is unit-tested
 * — the action is left as a DB fetch plus this call. Only the `duplicate` tier
 * stops a write, and an explicit confirmation always clears it.
 */
export function duplicateBlockError(
  candidates: DetachmentNameCandidate[],
  input: SimilarNameInput,
  confirmed: boolean,
): string | null {
  if (confirmed) return null
  if (!input.clientId) return null
  const dupes = findSimilarDetachments(candidates, input).filter((m) => m.tier === 'duplicate')
  return dupes.length > 0 ? duplicateBlockMessage(dupes.map((d) => d.name)) : null
}

/**
 * DB loader: every detachment for one client, trimmed to the comparison fields.
 * Scoped by client because that's the only set the matcher looks at — the
 * largest client (McDonald's) is 223 rows, so this stays well inside a single
 * PostgREST page and needs no chunking.
 */
export async function loadNameCandidates(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  supabase: any,
  clientId: string,
): Promise<DetachmentNameCandidate[]> {
  const { data } = await supabase
    .from('detachments')
    .select('id, name, status, city, client_id, latitude, longitude')
    .eq('client_id', clientId)
  return (data ?? []) as DetachmentNameCandidate[]
}
