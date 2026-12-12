// Tier-2 ("looser") duplicate matcher for the McDo responses import (issue #2387). Pure and synchronous. Tier 1 (`match.ts`: same store, same day,
// same McDo type, one-to-one) runs first and is never overridden; this tier looks at what tier 1 left `unmatched` / `ambiguous`, ignores the type,
// and decides on store + day + a description fingerprint (`desc-sig.ts`). It only PROPOSES pairs: the caller stores them as a preview and an admin
// applies exactly the reviewed set (`loose.ts`).
//
// Two populations (plan, Codex R1 item 3 and Fable 3): the COMPARISON population is every McDo-client UIR on that store + day in ANY review or send
// state, so a true twin that is pending approval, sent or not eligible still beats a false one-to-one; only a UIR flagged `mutable` can ever be
// applied. A pair is proposed only when ALL hold:
//   - the response has a usable signature and the UIR does too (an empty / template / too-short text never matches);
//   - the two sides carry the SAME numbers (camera 1 vs 2, 19:00 vs 21:00, amounts), an empty side against a non-empty one included;
//   - the response's "When" time and the UIR's PHT incident time are within TIME_TOLERANCE_MIN when both are known;
//   - Jaccard of the two bottom-k sketches is at least T_HI;
//   - each is the unique best of the other, with a margin of at least MARGIN over the runner-up on both sides.
// A pair rejected by the numbers or the time rule is a different incident: it neither matches nor counts as a competitor.

import { normalizeStoreNumber } from '../store-number'
import { FORMAT_VERSION, bottomKJaccard, minutesOfHhmm, sameNumbers } from './desc-sig'

/** Bump with any change to the thresholds or the rules above; stored with every preview. */
export const LOOSE_ALGO_VERSION = 1
export const T_HI = 0.35
export const MARGIN = 0.15
export const TIME_TOLERANCE_MIN = 90

export type ProposalKind = 'apply' | 'already_sent' | 'uncertain' | 'other'

/** A tier-1 leftover EAGLEWATCH response (the caller removes ours, already-linked and tier-1-matched rows). */
export interface LooseRow {
  responseId: string
  storeNumber: string
  /** Day key: the "When" date, else DATE REPORTED (plan Fable 6). */
  day: string | null
  /** "When" clock time `HH:MM`, or null. */
  whenTime: string | null
  /** null = the file had no description columns ("unavailable", never zero); [] = unusable text. */
  sig: readonly number[] | null
  nums: readonly string[] | null
  numsOverflow: boolean
  descFormat: number | null
}

/** One UIR of the comparison population. */
export interface LooseCand {
  uirId: string
  storeNumber: string
  /** Philippine-time incident day `YYYY-MM-DD`. */
  incidentDay: string
  /** Minutes since midnight of the PHT incident time; null when unknown. */
  incidentMinutes: number | null
  sig: readonly number[]
  nums: readonly string[]
  numsOverflow: boolean
  /** Eligible to be changed by an apply: unlocked, not uncertain, not a repeat chain member. Everything else is listed, never touched. */
  mutable: boolean
  /** How a pair that lands on this UIR is reported when it is not mutable. */
  kind: Exclude<ProposalKind, 'apply'>
}

export interface LoosePair {
  responseId: string
  uirId: string
  score: number
  margin: number
  kind: ProposalKind
}

export interface LooseResult {
  pairs: LoosePair[]
  /** One-to-one store + day pairs that did not make it (low score, rejected by numbers or time, unusable text): reported, never applied. */
  weak: number
  /** Responses the measurement could not judge: the file carried no description columns, or a fingerprint in another format. */
  unavailable: number
  /** Responses with a usable fingerprint on a store + day with at least one UIR. */
  considered: number
  rejectedNumbers: number
  rejectedTime: number
  /** Pairs the admin cleared one by one from a report page on an earlier import (mcdo_duplicate_rejections; the bulk undo of an import does NOT record them): scored candidates that were left out for that reason only. */
  previouslyCleared: number
}

const keyOf = (store: string, day: string): string => `${store}|${day}`

const usable = (sig: readonly number[] | null, overflow: boolean): boolean => sig !== null && sig.length > 0 && !overflow

export function matchLoose(
  rows: readonly LooseRow[],
  cands: readonly LooseCand[],
  reservedUirs: ReadonlySet<string> = new Set(),
  /** `${responseId}|${uirId}` of every pair an admin cleared one by one from a report page (never one the bulk undo undid): only THAT pair is dropped, both sides stay free for other pairs. */
  clearedPairs: ReadonlySet<string> = new Set(),
): LooseResult {
  const out: LooseResult = { pairs: [], weak: 0, unavailable: 0, considered: 0, rejectedNumbers: 0, rejectedTime: 0, previouslyCleared: 0 }

  const candsByKey = new Map<string, LooseCand[]>()
  for (const c of cands) {
    if (reservedUirs.has(c.uirId) || !c.incidentDay) continue
    const store = normalizeStoreNumber(c.storeNumber)
    if (!store) continue
    const k = keyOf(store, c.incidentDay)
    const list = candsByKey.get(k)
    if (list) list.push(c)
    else candsByKey.set(k, [c])
  }

  // Score every (row, candidate) pair on one store + day. `null` = not comparable (a different incident or no usable text).
  interface Scored {
    row: LooseRow
    key: string
    scores: Map<string, number>
  }
  const scored: Scored[] = []
  const rowsByKey = new Map<string, LooseRow[]>()
  const seen = new Set<string>()
  for (const r of rows) {
    if (seen.has(r.responseId)) continue
    seen.add(r.responseId)
    const store = normalizeStoreNumber(r.storeNumber)
    if (!store || !r.day) continue
    const k = keyOf(store, r.day)
    const list = rowsByKey.get(k)
    if (list) list.push(r)
    else rowsByKey.set(k, [r])
  }

  const clearedRows = new Set<string>()   // responses with a hand-cleared pair: reported as previously cleared, never also as too different
  for (const [key, keyRows] of rowsByKey) {
    const keyCands = candsByKey.get(key) ?? []
    for (const r of keyRows) {
      if (r.sig === null || (r.descFormat !== null && r.descFormat !== FORMAT_VERSION)) {
        out.unavailable++
        continue
      }
      const scores = new Map<string, number>()
      if (usable(r.sig, r.numsOverflow) && r.descFormat === FORMAT_VERSION && r.nums !== null) {
        if (keyCands.length > 0) out.considered++
        const rowMinutes = minutesOfHhmm(r.whenTime)
        for (const c of keyCands) {
          if (!usable(c.sig, c.numsOverflow)) continue
          if (!sameNumbers(r.nums, c.nums)) {
            out.rejectedNumbers++
            continue
          }
          if (rowMinutes !== null && c.incidentMinutes !== null && Math.abs(rowMinutes - c.incidentMinutes) > TIME_TOLERANCE_MIN) {
            out.rejectedTime++
            continue
          }
          if (clearedPairs.has(`${r.responseId}|${c.uirId}`)) {
            out.previouslyCleared++
            clearedRows.add(r.responseId)
            continue
          }
          scores.set(c.uirId, bottomKJaccard(r.sig, c.sig))
        }
      }
      scored.push({ row: r, key, scores })
    }
  }

  // The best two scores of each candidate over the rows on its key.
  const candBest = new Map<string, { best: number; bestRow: string; second: number }>()
  for (const s of scored) {
    for (const [uirId, score] of s.scores) {
      const cur = candBest.get(uirId)
      if (!cur) candBest.set(uirId, { best: score, bestRow: s.row.responseId, second: 0 })
      else if (score > cur.best) {
        cur.second = cur.best
        cur.best = score
        cur.bestRow = s.row.responseId
      } else if (score > cur.second) cur.second = score
    }
  }
  const byUir = new Map(cands.map((c) => [c.uirId, c]))

  const proposed = new Set<string>()
  for (const s of scored) {
    if (s.scores.size === 0) continue
    const ranked = [...s.scores.entries()].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))
    const [uirId, score] = ranked[0]!
    const rowSecond = ranked[1]?.[1] ?? 0
    if (score < T_HI || score - rowSecond < MARGIN) continue
    const cb = candBest.get(uirId)!
    if (cb.bestRow !== s.row.responseId || cb.best - cb.second < MARGIN) continue
    const cand = byUir.get(uirId)!
    out.pairs.push({
      responseId: s.row.responseId,
      uirId,
      score: Math.round(score * 1000) / 1000,
      margin: Math.round(Math.min(score - rowSecond, cb.best - cb.second) * 1000) / 1000,
      kind: cand.mutable ? 'apply' : cand.kind,
    })
    proposed.add(s.row.responseId)
  }

  // weak: a store + day with exactly one measurable response and one UIR that did not pair (reported, never applied); a cleared pair is already counted above.
  for (const [key, keyRows] of rowsByKey) {
    const keyCands = candsByKey.get(key) ?? []
    const [only] = keyRows
    if (keyRows.length === 1 && keyCands.length === 1 && only!.sig !== null && !proposed.has(only!.responseId) && !clearedRows.has(only!.responseId)) out.weak++
  }

  return out
}
