// Pure, dependency-free fuzzy matcher for McDo store ↔ detachment reconciliation.
// Built standalone so the quarterly importer (PR3) can reuse rankCandidates.

export type MatchBand = 'high' | 'medium' | 'low'

export type StoreLite = {
  id: string
  store_code: string
  store_name: string
  region: string | null
  pc: string | null
  agency: string | null
  /** Set when the ROG chart marks the store closed (the Reconcile queue still offers such a store, badged). */
  closed_at?: string | null
}

export type Candidate = { store: StoreLite; score: number; band: MatchBand }

const HIGH = 82
const MEDIUM = 55

// "sta"/"sto"/"st" → "santa"/"santo"/"saint" so both spellings collide.
const SAINT = /\b(sta|sto|st)\b\.?/g
const MCDO_PREFIX = /^mc\s*do(nald['’]?s)?\b/

export function normalizeStoreName(name: string): string {
  let s = (name ?? '').toLowerCase()
  s = s.replace(/\([^)]*\)/g, ' ').trim() // drop parentheticals: (Kia), (Unguarded)… (trimmed: "(Kia) McDo Foo" must still start with the prefix)
  s = s.replace(MCDO_PREFIX, ' ')           // drop a leading mcdo / mcdonald's (straight or curly apostrophe)
  s = s.replace(/&/g, ' and ')              // & → and
  s = s.replace(SAINT, (m) => (m.startsWith('sta') ? 'santa' : m.startsWith('sto') ? 'santo' : 'saint'))
  s = s.replace(/[^a-z0-9]+/g, ' ')         // punctuation → space
  return s.trim().replace(/\s+/g, ' ')
}

export function tokenize(name: string): string[] {
  const n = normalizeStoreName(name)
  return n.length ? n.split(' ') : []
}

// Classic Levenshtein, normalized to a 0..1 similarity ratio.
function levenshtein(a: string, b: string): number {
  if (a === b) return 0
  if (!a.length) return b.length
  if (!b.length) return a.length
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i)
  for (let i = 1; i <= a.length; i++) {
    const cur = [i]
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1
      cur[j] = Math.min(cur[j - 1] + 1, prev[j] + 1, prev[j - 1] + cost)
    }
    prev = cur
  }
  return prev[b.length]
}
function levRatio(a: string, b: string): number {
  const max = Math.max(a.length, b.length)
  return max === 0 ? 1 : 1 - levenshtein(a, b) / max
}

// 0..100 blended score. Jaccard on token sets is the primary signal; a
// substring-containment bonus rescues province-suffix / prefix noise
// pii-ok: place names, not people
// (Lubao ⊂ Lubao Pampanga, Lagro ⊂ Store 131); Levenshtein on the joined
// normalized string is the tie-breaker.
export function scoreMatch(detName: string, storeName: string): number {
  const da = tokenize(detName)
  const sb = tokenize(storeName)
  if (da.length === 0 || sb.length === 0) return 0
  const setA = new Set(da), setB = new Set(sb)
  let inter = 0
  for (const t of setA) if (setB.has(t)) inter++
  const union = new Set([...da, ...sb]).size
  const jaccard = inter / union

  const na = da.join(' '), nb = sb.join(' ')
  // 1 when the joined normalized strings have a substring relationship (one name
  // appears verbatim inside the other, e.g. "monumento" ⊂ "store 078").
  // Complements token-level `coverage`: it catches verbatim runs that survive
  // normalization even when not every token is shared.
  const contained = na === nb ? 1 : na.includes(nb) || nb.includes(na) ? 1 : 0
  // fraction of the SHORTER side's tokens that appear in the longer side
  const shorter = setA.size <= setB.size ? setA : setB
  const longer = shorter === setA ? setB : setA
  let covered = 0
  for (const t of shorter) if (longer.has(t)) covered++
  const coverage = shorter.size ? covered / shorter.size : 0

  const lev = levRatio(na, nb)

  // Perfect containment: all of the shorter side's tokens appear in the longer
  // side (e.g. "Lubao" ⊂ "Lubao Pampanga", "Lagro" ⊂ "Store 131").
  // Score on a ratio curve: shorter/longer=1.0 → 100, =0.5 → 82, =0.33 → 75.
  // This is a stronger signal than the token-weighted blend below.
  if (coverage >= 1.0 && contained === 1) {
    const ratio = shorter.size / longer.size
    return Math.round(Math.min(1, 0.62 + 0.40 * ratio) * 100)
  }
  // Standard blend for non-subset cases. Jaccard is dominant; coverage+lev
  // provide partial-overlap and string-similarity signals.
  const raw = 0.50 * jaccard + 0.28 * coverage + 0.12 * contained + 0.10 * lev
  return Math.round(Math.min(1, raw) * 100)
}

export function bandFor(score: number): MatchBand {
  if (score >= HIGH) return 'high'
  if (score >= MEDIUM) return 'medium'
  return 'low'
}

export function rankCandidates(
  detName: string,
  stores: StoreLite[],
  opts: { limit?: number; regionHint?: string | null } = {},
): Candidate[] {
  const limit = opts.limit ?? 5
  const scored = stores.map((store) => {
    let score = scoreMatch(detName, store.store_name)
    // Small region-sibling boost (never enough to fabricate a High on its own).
    if (opts.regionHint && store.region && store.region === opts.regionHint && score >= MEDIUM) {
      score = Math.min(100, score + 4)
    }
    return { store, score, band: bandFor(score) }
  })
  return scored
    .filter((c) => c.score >= MEDIUM)
    .sort((a, b) => b.score - a.score || a.store.store_name.localeCompare(b.store.store_name))
    .slice(0, limit)
}

export const MATCH_THRESHOLDS = { HIGH, MEDIUM } as const
