// lib/doc201/freshness-labels.ts
//
// The WORDING for per-type import freshness, in one place.
//
// computeDoc201Freshness (./freshness) resolves the facts — which types are
// behind the newest import and by how much. This module turns those facts into
// the sentences users read. It exists because the same freshness signal now
// renders on four surfaces with different rendering stacks: the admin Overview
// (server component), the supervisors portal (client component), the medical
// dashboard card, and the clinic-batch PDF / ICS footers (react-pdf + plain
// text). Those can't share a component, but they MUST share the wording — a
// supervisor reading "APE is behind that import" on the portal and something
// subtly different on the PDF would reasonably wonder which one to trust.
//
// Pure — no React, no Supabase, no react-pdf. Safe to import from a client
// component, a server component, and an ICS string builder alike.

import { fileDateLabel } from './pdf/format'
import { diffDaysPHT } from '@/lib/datetime/pht'
import { DOC201_IMPORT_STALE_DAYS } from './expiry'
import { dataAsOfFromImport, type DataAsOf, type DocTypeFreshness, type Doc201Freshness, type StaleColumn } from './freshness'
import type { ColumnDropHistory } from './column-history'

/** "Aug 5" within the current year, "Aug 5, 2025" otherwise — chips sit eight
 *  to a row, and the year is only informative when it differs. */
export function chipDateLabel(date: string, today: string): string {
  const label = fileDateLabel(date)
  return date.slice(0, 4) === today.slice(0, 4) ? label.replace(/,\s*\d{4}$/, '') : label
}

export function agoLabel(days: number): string {
  return days === 0 ? 'today' : days === 1 ? '1 day ago' : `${days} days ago`
}

/** "APE and Chest PA" / "APE, Chest PA and LESC" */
export function joinLabels(types: readonly DocTypeFreshness[]): string {
  const names = types.map((t) => t.label)
  if (names.length <= 1) return names[0] ?? ''
  return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`
}

/** The hover/`title` explanation for a single type's chip. `newestAsOf` is the
 *  newest batch's headline date (Doc201Freshness.newestData.asOf). */
export function chipTitle(t: DocTypeFreshness, newestAsOf: string): string {
  if (!t.lagging) return `As of ${fileDateLabel(t.dataAsOf!)} — current with the newest 201 list.`
  if (!t.dataAsOf) {
    return `No imported 201 list has ever carried the ${t.label} column, so there are no dates for this document type.`
  }
  const drops = t.droppedFrom === 1 ? 'The newest 201 list' : `The newest ${t.droppedFrom} 201 lists`
  return (
    `${drops} did not carry the ${t.label} column, so these dates are still as of ` +
    `${fileDateLabel(t.dataAsOf)} — ${t.dataLagDays} day${t.dataLagDays === 1 ? '' : 's'} behind ` +
    `${fileDateLabel(newestAsOf)}.`
  )
}

/** The amber prose naming every lagging type and the date its data is really
 *  as of. Returns null when nothing is behind — callers render nothing.
 *
 *  Lagging types usually share one fallback import; the dates are listed
 *  individually when they don't, rather than picking one and being wrong about
 *  the others. */
export function laggingSentence(freshness: Doc201Freshness): string | null {
  const { lagging, newestData } = freshness
  if (lagging.length === 0 || !newestData) return null
  const asOfDates = [...new Set(lagging.map((t) => (t.dataAsOf ? fileDateLabel(t.dataAsOf) : 'no import')))].join(' / ')
  const isAre = lagging.length === 1 ? 'is' : 'are'
  const thatThose = lagging.length === 1 ? 'that column' : 'those columns'
  const itsTheir = lagging.length === 1 ? 'its dates are' : 'their dates are'
  return (
    `${joinLabels(lagging)} ${isAre} behind the newest 201 list — the ${fileDateLabel(newestData.asOf)} ` +
    `export did not carry ${thatThose}, so ${itsTheir} still as of ${asOfDates}.`
  )
}

/** "Data as of Nov 3, 2026" — THE headline for how old the 201 data is (#1763).
 *  Same words on every surface; the export's as-of date, never the import day. */
export function dataAsOfHeadline(d: DataAsOf): string {
  return `Data as of ${fileDateLabel(d.asOf)}`
}

/** "imported Nov 5, 2026" — secondary text, ONLY when the import day differs
 *  from the as-of date; null otherwise. */
export function importedOnNote(d: DataAsOf): string | null {
  return d.importedOn ? `imported ${fileDateLabel(d.importedOn)}` : null
}

/** The one-line form for printouts, sheets and compact screens:
 *  "Data as of Nov 3, 2026" or "Data as of Nov 3, 2026 · imported Nov 5, 2026". */
export function dataAsOfText(d: DataAsOf): string {
  const note = importedOnNote(d)
  return note ? `${dataAsOfHeadline(d)} · ${note}` : dataAsOfHeadline(d)
}

/** "Data as of Nov 3, 2026 · imported Nov 5, 2026" for the newest committed import
 *  row (getDoc201LastImport / a CommittedBatchLite), or null before the first
 *  import. What every printout, sheet and compact screen passes as its
 *  "data as of" label — one function, so none can pick its own basis. */
export function lastImportDataAsOfLabel(last: { fileDate: string | null; importedAt: string } | null): string | null {
  return last ? dataAsOfText(dataAsOfFromImport(last)) : null
}

/** "Data as of Aug 12, 2026 (2 days ago) · imported Aug 14, 2026", plus the stale
 *  rider when the data's as-of date is older than DOC201_IMPORT_STALE_DAYS.
 *  `daysAgo` and `stale` are aged from `d.asOf` — the same basis as the
 *  headline — by the caller. */
export function lastImportLine(d: DataAsOf, daysAgo: number, stale: boolean): string {
  const note = importedOnNote(d)
  return `${dataAsOfHeadline(d)} (${agoLabel(daysAgo)})${note ? ` · ${note}` : ''}${stale ? ' — data may be stale' : ''}`
}

/** How old the newest data is and whether that is past DOC201_IMPORT_STALE_DAYS. The ONE place the stale threshold is applied: the freshness
 *  line and the "data is behind" banner both read it. Null when nothing was ever imported. */
export function importStaleness(freshness: Doc201Freshness, today: string): { daysAgo: number; stale: boolean } | null {
  if (!freshness.newestData) return null
  const daysAgo = diffDaysPHT(freshness.newestData.asOf, today)
  return { daysAgo, stale: daysAgo > DOC201_IMPORT_STALE_DAYS }
}

/** The one-line "data is behind" banner text, or null when nothing is behind: the newest import is stale, a column is behind the newest
 *  list, or an import did not finish. Null is "nothing to warn about", NOT a claim that the data is fresh. */
export function dataBehindLine(input: {
  freshness: Doc201Freshness
  today: string
  unfinished: UnfinishedImportCounts
}): string | null {
  const { freshness, today, unfinished } = input
  const reasons: string[] = []
  const age = importStaleness(freshness, today)
  if (age?.stale) reasons.push(`the newest import is ${agoLabel(age.daysAgo)}`)
  if (freshness.newestData && freshness.lagging.length > 0) {
    reasons.push(`${joinLabels(freshness.lagging)} ${freshness.lagging.length === 1 ? 'is' : 'are'} behind the newest list`)
  }
  const unfinishedTotal = unfinished.stopped + unfinished.superseded
  if (unfinishedTotal > 0) {
    reasons.push(unfinishedTotal === 1 ? "an import didn't finish" : `${unfinishedTotal} imports didn't finish`)
  }
  if (reasons.length === 0) return null
  const sentence = reasons.join('; ')
  return `Some data is behind: ${sentence}.`
}

/** The recorded counters of a committed batch, as the slim overview read
 *  carries them. All optional: batches committed before the counters existed
 *  (or with a partial stats blob) simply lack them. */
export interface LastImportCounts {
  rowsRead?: number
  recordsCreated?: number
  recordsUpdated?: number
  licensesCreated?: number
  licensesUpdated?: number
}

const COUNT_FMT = new Intl.NumberFormat('en-PH')

/** "1,234 rows read · 12 created · 340 updated" — the newest import's recorded
 *  snapshot: rowsRead is the parsed row count, created / updated come from the
 *  commit plan (employee-record plus licence channels summed). It states what
 *  was recorded at commit, nothing stronger. Null (render nothing) when there
 *  are no stats or no numeric rowsRead; missing created / updated counters
 *  count as 0. */
export function lastImportCountsLine(stats: LastImportCounts | null | undefined): string | null {
  if (!stats || typeof stats.rowsRead !== 'number' || !Number.isFinite(stats.rowsRead)) return null
  const n = (v: number | undefined) => (typeof v === 'number' && Number.isFinite(v) ? v : 0)
  const created = n(stats.recordsCreated) + n(stats.licensesCreated)
  const updated = n(stats.recordsUpdated) + n(stats.licensesUpdated)
  return `${COUNT_FMT.format(stats.rowsRead)} rows read · ${COUNT_FMT.format(created)} created · ${COUNT_FMT.format(updated)} updated`
}

/** Unfinished-import counts for the overview notice (saving batches are
 *  deliberately not counted — a commit is running, nothing to do). */
export interface UnfinishedImportCounts {
  stopped: number
  superseded: number
}

/** Tally unfinished imports for the notice. 'saving' (a commit running right
 *  now) is ignored; an absent state means 'stopped'. */
export function countUnfinishedImports(
  rows: readonly { state?: 'saving' | 'superseded' | 'stopped' }[],
): UnfinishedImportCounts {
  let stopped = 0
  let superseded = 0
  for (const r of rows) {
    if (r.state === 'superseded') superseded++
    else if (r.state === undefined || r.state === 'stopped') stopped++
  }
  return { stopped, superseded }
}

export interface UnfinishedImportNotice {
  text: string
  /** Editors only: the link text and where it goes. */
  linkText?: string
  href?: string
}

export const UNFINISHED_IMPORT_HREF = '/dashboard/admin/deployment/expiring-files/import'

/** The overview's "an import didn't finish" line. Null when nothing is
 *  unfinished. Editors get a link to the Import page; viewers get the same
 *  fact plus who can act. A stopped batch is finished; a batch superseded by a
 *  newer import can only be discarded, so a superseded-only notice says that. */
export function unfinishedImportNotice(
  counts: UnfinishedImportCounts,
  canEdit: boolean,
): UnfinishedImportNotice | null {
  const { stopped, superseded } = counts
  const total = stopped + superseded
  if (total <= 0) return null

  if (stopped > 0) {
    const text = total === 1 ? "An import didn't finish" : `${total} imports didn't finish`
    return canEdit
      ? { text: `${text} —`, linkText: total === 1 ? 'finish it' : 'finish them', href: UNFINISHED_IMPORT_HREF }
      : { text: `${text} — someone with edit access can finish ${total === 1 ? 'it' : 'them'} on the Import page` }
  }

  const text = superseded === 1 ? "An out-of-date import didn't finish" : `${superseded} out-of-date imports didn't finish`
  return canEdit
    ? { text: `${text} —`, linkText: superseded === 1 ? 'discard it' : 'discard them', href: UNFINISHED_IMPORT_HREF }
    : { text: `${text} — someone with edit access can discard ${superseded === 1 ? 'it' : 'them'} on the Import page` }
}

/** "Basis: …" — the as-of import behind a set of counts, grouped so the common
 *  case (both medical types from the same import) reads as one date and a
 *  split (one column dropped, the other not) still names both.
 *
 *  Originally local to the Monday medical digest (PR #829); promoted here
 *  unchanged when the clinic-batch PDF and the ICS download needed the same
 *  sentence. A printed sheet or a downloaded calendar event outlives the screen
 *  it came from, so each has to carry its own provenance — and it has to be the
 *  SAME provenance the digest states, or the two disagree.
 *
 *  `types` is the caller's relevant subset (the clinic surfaces pass APE +
 *  Chest PA via freshnessFor). Returns null for an empty subset — callers
 *  render nothing. */
export function basisLine(types: readonly DocTypeFreshness[], newestAsOf: string | null): string | null {
  if (types.length === 0) return null
  if (!newestAsOf) return 'Basis: no 201 list has been imported yet.'

  // Group by as-of so "APE and Chest PA as of Aug 5" beats naming each twice.
  const groups = new Map<string, string[]>()
  for (const t of types) {
    const key = t.dataAsOf ?? ''
    groups.set(key, [...(groups.get(key) ?? []), t.label])
  }
  const parts = [...groups].map(([asOf, labels]) => {
    const who = labels.length > 1 ? `${labels.slice(0, -1).join(', ')} and ${labels[labels.length - 1]}` : labels[0]
    return asOf ? `${who} as of ${fileDateLabel(asOf)}` : `${who} never imported`
  })

  const lagging = types.filter((t) => t.lagging)
  if (lagging.length === 0) return `Basis: ${parts.join('; ')}.`

  const cols = lagging.map((t) => t.label).join(' and ')
  const worst = Math.max(...lagging.map((t) => t.dataLagDays))
  const behind = worst > 0 ? `, so ${lagging.length === types.length ? 'these' : 'those'} counts are ${worst} day${worst === 1 ? '' : 's'} behind` : ''
  return (
    `Basis: ${parts.join('; ')} — the newest 201 list (${fileDateLabel(newestAsOf)}) ` +
    `did not carry the ${cols} column${lagging.length === 1 ? '' : 's'}${behind}.`
  )
}

// ---------------------------------------------------------------------------
// Notification wording.
//
// These two report the act of importing (an import that dropped a column; a
// column no import has carried lately), so they stay on the IMPORT day on
// purpose, like the reminder cron that sends them — the screens above headline
// the export as-of date (#1763).
//
// Everything above renders NEXT TO the thing it describes — the chips, the
// counts, the printed worksheet. A notification does not: it lands in an inbox
// (and an email) hours later, read by someone who is not looking at the
// Overview and may not know what an "optional column" is. So these two say the
// whole thing — what happened, what it did and did not change, and what
// actually fixes it — rather than leaning on surrounding context.
// ---------------------------------------------------------------------------

/** The surfaces that read these dates, named once so both alerts agree. */
const AFFECTED_SURFACES =
  'the Overview, the supervisors portal, the medical dashboard card and the clinic printouts'

/** "the last 2 exports in a row" / per-column when the runs differ. */
function runSentence(dropped: readonly DocTypeFreshness[]): string {
  const runs = [...new Set(dropped.map((t) => t.droppedFrom))]
  if (runs.length === 1) {
    const n = runs[0]
    if (n <= 1) return ''
    return `${joinLabels(dropped)} ${dropped.length === 1 ? 'has' : 'have'} now been missing from ${n} exports in a row.`
  }
  const parts = dropped
    .filter((t) => t.droppedFrom > 1)
    .map((t) => `${t.label} from the last ${t.droppedFrom}`)
  return parts.length === 0 ? '' : `Consecutive exports missing a column: ${parts.join('; ')}.`
}

/**
 * Item 3 — fired once per COMMITTED import that dropped an optional column.
 *
 * The import preview already says this, but only to whoever ran the import, at
 * the one moment they are focused on getting the file in. The person who has
 * to act on it — whoever asks HR to put the column back — was never told. This
 * is that telling.
 *
 * `dropped` is the freshness rows for the absent keys, resolved AFTER the
 * commit, so `asOf` already accounts for the batch just written and
 * `droppedFrom` counts it. Returns null for an empty list (nothing dropped).
 */
export function droppedColumnsAlert(input: {
  dropped: readonly DocTypeFreshness[]
  /** PHT date the batch was committed. */
  importedOn: string
  /** The export's own as-of date, when the filename carried one. */
  fileDate: string | null
  sourceFilename: string
}): { title: string; body: string } | null {
  const { dropped, importedOn, fileDate, sourceFilename } = input
  if (dropped.length === 0) return null

  const names = joinLabels(dropped)
  const stamp = fileDate ? ` (file dated ${fileDateLabel(fileDate)})` : ''

  // Grouped by the import their dates fall back to, same reason basisLine
  // groups: the common case is one shared fallback, and naming it twice reads
  // like two separate problems.
  const groups = new Map<string, string[]>()
  for (const t of dropped) groups.set(t.asOf ?? '', [...(groups.get(t.asOf ?? '') ?? []), t.label])
  const fallback = [...groups]
    .map(([asOf, labels]) => {
      const who = labels.length > 1 ? `${labels.slice(0, -1).join(', ')} and ${labels[labels.length - 1]}` : labels[0]
      return asOf
        ? `${who} ${labels.length > 1 ? 'are' : 'is'} still as of the ${fileDateLabel(asOf)} import`
        : `no import on record has ever carried ${who}, so there are no dates for ${labels.length > 1 ? 'those types' : 'that type'} at all`
    })
    .join('; ')

  const worstLag = Math.max(...dropped.map((t) => t.lagDays))
  const behind = worstLag > 0 ? ` — ${worstLag} day${worstLag === 1 ? '' : 's'} behind this one` : ''

  const lines = [
    `"${sourceFilename}" was committed on ${fileDateLabel(importedOn)}${stamp} without the ${names} column${dropped.length === 1 ? '' : 's'}.`,
    '',
    `Nothing was blanked or overwritten: ${fallback}${behind}. Those dates now show as behind on ${AFFECTED_SURFACES}.`,
  ]
  const run = runSentence(dropped)
  if (run) lines.push('', run)
  lines.push(
    '',
    'Re-importing the same file will not fix this — the column has to come back in the export template at source. Ask HR to restore it before the next export.',
  )

  return {
    title: `201 import did not carry ${names}`,
    body: lines.join('\n'),
  }
}

/**
 * Item 4 — fired by the daily import-reminder cron when a dropped column has
 * stood still longer than the whole-import staleness threshold.
 *
 * Deliberately a different sentence from droppedColumnsAlert: that one reports
 * an event ("this import dropped a column"), this one reports a STATE that has
 * outlived the point where a dropped column is a hiccup. The distinction the
 * body has to carry is that the ordinary remedy — run another import — will
 * not help here, because imports are already running.
 */
export function staleColumnsAlert(
  stale: readonly StaleColumn[],
  thresholdDays: number,
): { title: string; body: string } | null {
  if (stale.length === 0) return null
  const names = stale.map((t) => t.label)
  const who = names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}` : names[0]
  const worst = Math.max(...stale.map((t) => t.daysSinceCarried))

  const perColumn = stale.map((t) => {
    const dropped =
      t.droppedFrom > 0
        ? ` The ${t.droppedFrom} export${t.droppedFrom === 1 ? '' : 's'} since then dropped the column.`
        : ''
    return `${t.label}: last carried by the ${fileDateLabel(t.asOf)} import — ${agoLabel(t.daysSinceCarried)}.${dropped}`
  })

  return {
    title: `201 list: ${who} not imported in ${worst} day${worst === 1 ? '' : 's'}`,
    body: [
      `${who} ${names.length > 1 ? 'have' : 'has'} not been refreshed by any 201 list in over ${thresholdDays} days, which is the same threshold at which a missing import as a whole is treated as stale.`,
      '',
      ...perColumn,
      '',
      `Imports themselves are arriving on time, so running another one will not clear this — the column has to be restored in HR's export template. Until then, every ${who} date on ${AFFECTED_SURFACES} is that old.`,
    ].join('\n'),
  }
}

// ---------------------------------------------------------------------------
// Drop-history wording (./column-history).
//
// Everything above describes a state — how old, how far behind. These describe
// a RATE, and a rate is only as honest as the window it was measured over. So
// each of these either states the denominator or is meant to sit directly
// beside `historyWindowNote`, which does.
// ---------------------------------------------------------------------------

/** "2 of 2" — the bare rate, for a table cell that has a header above it. */
export function dropRateLabel(h: ColumnDropHistory): string {
  return `${h.dropped} of ${h.considered}`
}

/** What the run means, in words: the urgency the bare rate leaves out.
 *
 *  "2 of 4" reads the same whether a column stopped arriving two months ago or
 *  drops every other week and came through fine this time. currentRun is the
 *  difference, and it is the part that decides whether anyone needs to act
 *  today. */
export function dropRunLabel(h: ColumnDropHistory): string {
  if (h.currentRun === 0) {
    const times = h.dropped === 1 ? 'once' : `${h.dropped} times`
    return `arrived in the newest import — missing ${times} before that`
  }
  if (h.currentRun === 1) return 'missing from the newest import'
  return `missing from the last ${h.currentRun} imports in a row`
}

/** The sentence that makes the denominator legible.
 *
 *  Column presence has only been recorded since 2026-08-13, so early on the
 *  window is much shorter than the number of imports on file. Saying "the last
 *  2 imports" without saying why would look like the Overview had forgotten the
 *  other two. */
export function historyWindowNote(considered: number, unrecorded: number): string {
  const base =
    considered === 1
      ? 'Based on the 1 import that recorded which columns arrived'
      : `Based on the last ${considered} imports that recorded which columns arrived`
  if (unrecorded === 0) return `${base}.`
  const n = unrecorded === 1 ? '1 earlier import predates' : `${unrecorded} earlier imports predate`
  return `${base} — ${n} that recording and ${unrecorded === 1 ? 'is' : 'are'} not counted.`
}

/** One column's history as a single sentence, for surfaces with no table to
 *  put it in (the anomaly card's row text, the HR notice). Self-contained: it
 *  names the denominator itself rather than relying on a nearby note. */
export function dropHistorySentence(h: ColumnDropHistory): string {
  const imports = h.considered === 1 ? 'import' : 'imports'
  return `${h.label} — missing from ${h.dropped} of the last ${h.considered} ${imports} (${dropRunLabel(h)})`
}
