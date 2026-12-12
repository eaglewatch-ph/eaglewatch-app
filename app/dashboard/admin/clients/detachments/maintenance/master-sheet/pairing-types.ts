import type { PairSuggestion } from '@/lib/master-sheet/pairing'
import type { HeadcountView } from '@/lib/master-sheet/headcount'

/** A suggestion as the page sends it: each candidate site carries its headcount verdict (null = nothing to compare) and what tells it from a same-named site. */
export type PairingSuggestion = Omit<PairSuggestion, 'candidates'> & { candidates: { id: string; name: string; detail?: string; headcount?: HeadcountView | null }[] }

export type PairingActions = {
  confirmPairs: (pairs: { sheetRowId: string; detachmentId: string }[], mode?: 'bulk' | 'manual') => Promise<{ ok: true; paired: number; skipped: string[] } | { error: string }>
  skipSheetRow: (sheetRowId: string, reason: string) => Promise<{ ok: true } | { error: string }>
  /** One more site on a row that already has one (never sent by Pair). */
  addSite: (sheetRowId: string, detachmentId: string) => Promise<{ ok: true } | { error: string }>
  /** Removes exactly one link: a site (detachmentId, no reason) or a skip (no detachmentId, its reason). */
  unpair: (sheetRowId: string, detachmentId: string | null, skipReason: string | null) => Promise<{ ok: true } | { error: string }>
  /** "Looks right": marks these automatic pairs checked, so they leave the review list (they stay under Paired and skipped). */
  markAutoPairsChecked: (pairs: AutoPairRef[]) => Promise<{ ok: true; marked: number; checkedAt: string | null; links: AutoPairRef[] } | { error: string }>
  /**
   * "Send back to review" (and the Undo of the toast after "Looks right" / "Mark all"): clears the checked state of these automatic pairs, so they return to the review list.
   * `checkedAt` names the check the caller saw: only a pair still carrying exactly that check is cleared. `onlyOwn` (the Undo) also requires the caller to be the checker.
   */
  unmarkAutoPairsChecked: (pairs: AutoPairRef[], checkedAt: string, onlyOwn?: boolean) => Promise<{ ok: true; unmarked: number } | { error: string }>
}

/** The link row the page showed (linkId), with its sheet row and site: what the checked-state actions name, so a link replaced since is never touched. */
export type AutoPairRef = { linkId: string; sheetRowId: string; detachmentId: string }

/** A saved sheet row: paired to one or several app sites (a combined row), or skipped with a reason. `combinedHint`: a slash row with exactly one site. */
export type SettledLink = {
  sheetRowId: string
  sheetName: string
  sites: {
    detachmentId: string
    detachmentName: string
    /** Location or client, so two same-named sites read differently. */
    detail?: string
    /** The link row this site is saved on (what "Send back to review" names). */
    linkId?: string
    /** Paired by the daily check, not by a person. */
    auto?: boolean
    /** When staff marked this automatic pair "Looks right" (null = still to review), and who (null = unknown or no longer there). */
    checkedAt?: string | null
    checkedByName?: string | null
  }[]
  skipReason: string | null
  combinedHint: boolean
  /** The sheet row against the TOTAL of its sites (the check's own comparison). */
  headcount?: HeadcountView | null
}

/** One site the daily check paired by itself (exact name match) and nobody has marked "Looks right" yet: shown for review, with the same Unpair as the paired list. */
export type AutoPairedLink = { linkId: string; sheetRowId: string; sheetName: string; detachmentId: string; detachmentName: string; detail?: string; pairedAt: string; headcount?: HeadcountView | null }

// "Depot — Makati": the name, then what tells it from a same-named site (nothing when there is none).
export const siteLabel = (s: { detachmentName: string; detail?: string }) => (s.detail ? `${s.detachmentName} — ${s.detail}` : s.detachmentName)

// Row IDs are free sheet text, so a row-keyed record is read only through its own entries (never `constructor`, `__proto__`, ...).
export const own = <T,>(m: Record<string, T>, id: string): T | undefined => (Object.hasOwn(m, id) ? m[id] : undefined)
