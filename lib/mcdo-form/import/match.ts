// Duplicate matcher for the McDo responses import (spec §5.8 / D4): skip a UIR only when it is a clear
// one-to-one match with an EAGLEWATCH response in McDo's workbook. Anything ambiguous is sent as normal.
// Pure and synchronous; the caller loads the candidates and receipts.

import { normalizeStoreNumber } from '../store-number'
import type { SendState } from '../types'

/** The part of a reduced response row the matcher reads (see `McdoResponseRow`). */
export interface MatchRow {
  responseId: string
  storeNumber: string
  dateReported: string | null
  whenDate: string | null
  mcdoType: string | null
  agency: string
}

/**
 * An approved UIR that could still be a duplicate of a hand-filed entry: unlocked eligible rows
 * (`received`, `held`, `queued`, …) and `uncertain` ones. `mcdoType` is the McDo type the UIR would be
 * sent as (override or mapping); a UIR with no resolvable type is left out by the caller.
 */
export interface McdoCandidate {
  uirId: string
  storeNumber: string
  /** Philippine-time incident day, `YYYY-MM-DD` (`uir_mcdo_sends.incident_day`). */
  incidentDay: string
  mcdoType: string | null
  state: SendState
}

export interface MatchResult {
  /** Clear one-to-one pairs. */
  matched: { responseId: string; uirId: string }[]
  /** Responses already in `mcdo_receipts` (we sent them, or an admin confirmed them). */
  ours: string[]
  /** EAGLEWATCH responses with more than one possible partner, or whose partner has several. */
  ambiguous: string[]
  /** EAGLEWATCH responses with no candidate at all. */
  unmatched: string[]
  /** Responses linked by an earlier import (`alreadyLinked`): not matched again. */
  skipped: string[]
}

const OUR_AGENCY = 'eaglewatch'
const fold = (s: string): string => s.replace(/\s+/g, ' ').trim().toLowerCase()
const keyOf = (store: string, day: string, type: string): string => `${store}|${day}|${type}`

export function matchHandFiled(
  rows: readonly MatchRow[],
  cands: readonly McdoCandidate[],
  knownReceipts: ReadonlySet<string>,
  alreadyLinked: ReadonlySet<string> = new Set(),
): MatchResult {
  const out: MatchResult = { matched: [], ours: [], ambiguous: [], unmatched: [], skipped: [] }

  // Other agencies' rows are out of scope; a repeated response id counts once.
  const seen = new Set<string>()
  const graphRows: { id: string; keys: string[] }[] = []
  for (const r of rows) {
    if (fold(r.agency) !== OUR_AGENCY || seen.has(r.responseId)) continue
    seen.add(r.responseId)
    if (knownReceipts.has(r.responseId)) {
      out.ours.push(r.responseId)
      continue
    }
    if (alreadyLinked.has(r.responseId)) {
      out.skipped.push(r.responseId)
      continue
    }
    const store = normalizeStoreNumber(r.storeNumber)
    const type = r.mcdoType ? fold(r.mcdoType) : ''
    // A response's day keys: DATE REPORTED and the When date (they can differ across midnight).
    const days = new Set([r.dateReported, r.whenDate].filter((d): d is string => !!d))
    graphRows.push({ id: r.responseId, keys: store && type ? [...days].map((d) => keyOf(store, d, type)) : [] })
  }

  // Index both sides by key.
  const candsByKey = new Map<string, string[]>()
  for (const c of cands) {
    if (!c.mcdoType || !c.incidentDay) continue
    const store = normalizeStoreNumber(c.storeNumber)
    if (!store) continue
    const k = keyOf(store, c.incidentDay, fold(c.mcdoType))
    const list = candsByKey.get(k)
    if (list) list.push(c.uirId)
    else candsByKey.set(k, [c.uirId])
  }
  const rowsByKey = new Map<string, Set<string>>()
  for (const g of graphRows) {
    for (const k of g.keys) {
      const set = rowsByKey.get(k)
      if (set) set.add(g.id)
      else rowsByKey.set(k, new Set([g.id]))
    }
  }

  // A response's partners = union of candidates over its keys; a candidate's partners = union of
  // responses over the keys of that candidate (one key per candidate). Match only when both are one.
  for (const g of graphRows) {
    const partners = new Set<string>()
    for (const k of g.keys) for (const u of candsByKey.get(k) ?? []) partners.add(u)
    if (partners.size === 0) {
      out.unmatched.push(g.id)
      continue
    }
    if (partners.size > 1) {
      out.ambiguous.push(g.id)
      continue
    }
    const [uirId] = partners
    const key = g.keys.find((k) => (candsByKey.get(k) ?? []).includes(uirId))!
    const uirsOnKey = candsByKey.get(key) ?? []
    const rowsOnKey = rowsByKey.get(key) ?? new Set<string>()
    if (uirsOnKey.length === 1 && rowsOnKey.size === 1) out.matched.push({ responseId: g.id, uirId })
    else out.ambiguous.push(g.id)
  }
  return out
}
