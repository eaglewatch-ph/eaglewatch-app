// Plain, client-safe pieces of the looser duplicate matcher (#2387): what the import card shows, the non-narrative provenance object stored with
// a preview, how a send row becomes a mutable or listed-only candidate, and which pairs the admin is shown as the precision sample.
// Everything here is numbers, UIR ids and fixed enums: no description text ever appears in these shapes.

import type { LoosePair, LooseResult, ProposalKind } from './match-loose'
import { LOOSE_ALGO_VERSION, MARGIN, T_HI } from './match-loose'

/** One pair as the admin sees it: compare the response ID with McDo's workbook, the UIR with our report. */
export interface LooseShownPair {
  responseId: string
  uirId: string
  score: number
  margin: number
}

export interface LoosePreviewView {
  importId: string
  /** The reviewed generation an apply must carry; null = nothing previewed yet. */
  previewId: string | null
  previewedAt: string | null
  /** null = not applied; 'applying' = an apply holds the generation; 'applied' = every proposal reached a decision. */
  applyState: 'applying' | 'applied' | null
  wouldApply: number
  alreadySent: number
  uncertain: number
  other: number
  weak: number
  /** Pairs left out because an admin cleared them by hand on an earlier import. */
  previouslyCleared: number
  /** Responses the measurement could not judge (the workbook lacked the description columns, or a different fingerprint format). */
  unavailable: number
  rejectedNumbers: number
  rejectedTime: number
  /** Proposals by what happened at apply. */
  applied: number
  stale: number
  sentSince: number
  refused: number
  /** Loose links of this import that can still be undone (a bulk undo re-proves each one). */
  looseLinks: number
  /** A spread of the apply pairs by score, lowest first, so the owner reviews precision and not only counts. */
  sample: LooseShownPair[]
  /** Likely duplicates of reports we already sent: ask McDo to delete one entry. Capped; the totals are in `alreadySent`. */
  alreadySentList: LooseShownPair[]
  uncertainList: LooseShownPair[]
}

/** The flat provenance object stored with a preview (`mcdo_form_imports.loose`): numbers only. Keys are `[a-z0-9_]`. */
export function provenanceOf(result: LooseResult, leftoverRows: number): Record<string, number> {
  const count = (k: ProposalKind) => result.pairs.filter((p) => p.kind === k).length
  return {
    algo: LOOSE_ALGO_VERSION,
    t_hi: T_HI,
    margin_min: MARGIN,
    leftover_rows: leftoverRows,
    considered: result.considered,
    would_apply: count('apply'),
    already_sent: count('already_sent'),
    uncertain: count('uncertain'),
    other: count('other'),
    weak: result.weak,
    previously_cleared: result.previouslyCleared,
    unavailable: result.unavailable,
    rejected_numbers: result.rejectedNumbers,
    rejected_time: result.rejectedTime,
  }
}

/**
 * Up to `n` pairs spread over the score range, lowest score first (the pairs most likely to be wrong are always included), so the sample
 * the owner reviews is not just the easy ones. Deterministic: the same pairs give the same sample.
 */
export function sampleOf(pairs: readonly LoosePair[], n: number = 12): LooseShownPair[] {
  const apply = pairs.filter((p) => p.kind === 'apply').sort((a, b) => a.score - b.score || (a.responseId < b.responseId ? -1 : 1))
  const shown = (p: LoosePair): LooseShownPair => ({ responseId: p.responseId, uirId: p.uirId, score: p.score, margin: p.margin })
  if (apply.length <= n) return apply.map(shown)
  const lowest = Math.min(3, n)
  const picked = new Set<number>()
  for (let i = 0; i < lowest; i++) picked.add(i)
  const rest = n - lowest
  for (let i = 0; i < rest; i++) picked.add(lowest + Math.floor(((i + 0.5) * (apply.length - lowest)) / rest))
  return [...picked].sort((a, b) => a - b).map((i) => shown(apply[i]!))
}

/** What the sender can still do to a UIR, from its send row and receipt: decides if a loose pair on it is applied or only listed. */
export interface SendFacts {
  state: string
  hasReceipt: boolean
  receiptSource: string | null
  repeatOfUirId: string | null
  /** A member of its repeat chain is `skipped_repeat` (a later anchor cannot suppress an earlier queued member: repeats.ts). */
  chainExcluded: boolean
}

const MUTABLE_STATES = new Set(['received', 'held', 'awaiting_ai', 'queued', 'failed'])

export function classifyCandidate(f: SendFacts | null): { mutable: boolean; kind: Exclude<ProposalKind, 'apply'> } {
  // no send row: the UIR is not approved (or not yet seen by the sender): it competes but is never touched
  if (!f) return { mutable: false, kind: 'other' }
  if (f.state === 'uncertain') return { mutable: false, kind: 'uncertain' }
  if (f.state === 'sent' || (f.hasReceipt && f.receiptSource !== 'duplicate')) return { mutable: false, kind: 'already_sent' }
  const mutable = MUTABLE_STATES.has(f.state) && !f.hasReceipt && f.repeatOfUirId === null && !f.chainExcluded
  return { mutable, kind: 'other' }
}
