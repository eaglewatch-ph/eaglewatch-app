// lib/doc201/column-history.ts
//
// How often each optional 201 column actually arrives — the drop RATE, across
// the recent committed imports.
//
// ./freshness answers "how old is this column's data" (one date, one lag). That
// is the right question on screen, next to the numbers. It is the wrong
// question for the conversation with HR, because it describes a single moment:
// "APE is 7 days behind" invites "fine, it'll be in the next one." What ends
// that exchange is the pattern — "APE has been missing from 4 of the last 6
// exports" — which is a claim about HR's template, not about one bad file.
//
// THE DENOMINATOR IS THE WHOLE DESIGN. `absentOptionalColumns` has only been
// recorded on batches committed from 2026-08-13 onward; older batches carry
// null. ./freshness deliberately reads null as "carried everything", which is
// correct there — it is resolving which import a date came from, and an
// unrecorded batch is not evidence of a drop. Carrying that reading into a
// STATISTIC would be dishonest in a specific direction: it would put imports
// that cannot testify into the denominator as though they had testified for
// the defence. On 2026-08-14 that turns a true "missing from 1 of the 2 imports
// we can actually check" into a flattering "1 of 4".
//
// So unrecorded batches are excluded from the count and reported separately, and
// every caller states the window it measured. As older batches age out of the
// 12-batch window this converges on the plain reading by itself.
//
// Pure — no Supabase, no React. The Overview already holds the batches
// (getCommittedBatches), so this costs no extra query.

import { DOC201_GRID_SHORT_LABELS, type Doc201GridKey } from './expiry'
import { DOC201_OPTIONAL_GRID_KEYS } from './freshness'

/** One committed import, reduced to what drop history needs. Same shape family
 *  as FreshnessBatch — callers hand both the same rows. */
export interface ColumnHistoryBatch {
  /** PHT calendar date the batch was committed. */
  importDate: string
  /** The export's own as-of date, when the filename carried one. */
  fileDate: string | null
  /** Optional columns this file did NOT carry. `null`/`undefined` means the
   *  batch predates column-presence recording — NOT counted either way. */
  absentColumns?: readonly string[] | null
  /** Optional columns this batch had no way to record (freshness.ts unrecordedColumns): left out of that column's counts. */
  unrecordedColumns?: readonly string[] | null
}

/** One import's verdict for one column. Only ever built from batches that
 *  recorded presence, so `dropped` is a fact rather than an assumption. */
export interface ColumnDropMark {
  importDate: string
  fileDate: string | null
  dropped: boolean
}

export interface ColumnDropHistory {
  key: Doc201GridKey
  /** Short grid label ("APE", "Chest PA", "LESC"). */
  label: string
  /** Recorded imports that did NOT carry this column. */
  dropped: number
  /** Recorded imports examined — the denominator. Equals
   *  Doc201ColumnHistory.considered; repeated per column so a caller rendering
   *  one row does not have to reach for the parent. */
  considered: number
  /** Consecutive newest recorded imports that dropped it. 0 when the newest
   *  recorded import carried it. This is the urgency signal: a column dropped
   *  twice months ago and fine since is not the same problem as one missing
   *  right now. */
  currentRun: number
  /** Longest run of consecutive drops anywhere in the window — distinguishes
   *  "drops every other time" from "stopped arriving in March". */
  longestRun: number
  /** Per-import verdicts, NEWEST FIRST (the order batches arrive in). Callers
   *  rendering a left-to-right timeline reverse it — BatchTrendSection plots
   *  oldest→newest and these sit on the same page. */
  marks: ColumnDropMark[]
}

export interface Doc201ColumnHistory {
  /** Recorded imports in the window — the denominator behind every rate. */
  considered: number
  /** Imports in the window that predate presence-recording. Excluded from
   *  every count; surfaced so the UI can say why the denominator is small. */
  unrecorded: number
  /** Only columns dropped at least once, most urgent first. A column that has
   *  never been dropped is not news, and listing all three every time buries
   *  the one that matters. */
  columns: ColumnDropHistory[]
}

/**
 * Drop history per optional column, over the supplied batches.
 *
 * `batches` MUST be newest-first (the order getCommittedBatches returns).
 * Bound the window by passing fewer batches — this reads all of them.
 *
 * Returns an empty `columns` list when nothing was ever dropped, when no batch
 * recorded presence, or when there are no batches at all. Callers render
 * nothing in that case rather than an empty table.
 */
export function computeColumnDropHistory(
  batches: readonly ColumnHistoryBatch[],
  keys: readonly Doc201GridKey[] = DOC201_OPTIONAL_GRID_KEYS,
): Doc201ColumnHistory {
  // Split first: only recorded batches may contribute to any count.
  const recorded = batches.filter((b) => b.absentColumns != null)
  const unrecorded = batches.length - recorded.length

  const columns: ColumnDropHistory[] = []
  for (const key of keys) {
    const recordedForKey = recorded.filter((b) => !b.unrecordedColumns?.includes(key))
    const marks: ColumnDropMark[] = recordedForKey.map((b) => ({
      importDate: b.importDate,
      fileDate: b.fileDate,
      dropped: b.absentColumns!.includes(key),
    }))

    const dropped = marks.filter((m) => m.dropped).length
    if (dropped === 0) continue

    // marks is newest-first, so the leading run IS the current run.
    let currentRun = 0
    while (currentRun < marks.length && marks[currentRun].dropped) currentRun += 1

    let longestRun = 0
    let run = 0
    for (const m of marks) {
      run = m.dropped ? run + 1 : 0
      if (run > longestRun) longestRun = run
    }

    columns.push({
      key,
      label: DOC201_GRID_SHORT_LABELS[key],
      dropped,
      considered: recordedForKey.length,
      currentRun,
      longestRun,
      marks,
    })
  }

  // Actively-missing first (currentRun), then by how often, then alphabetical
  // so the order is stable when two columns drop together — which is the
  // common case, since APE and Chest PA come from the same source sheet.
  columns.sort(
    (a, b) =>
      b.currentRun - a.currentRun ||
      b.dropped - a.dropped ||
      a.label.localeCompare(b.label),
  )

  return { considered: recorded.length, unrecorded, columns }
}
