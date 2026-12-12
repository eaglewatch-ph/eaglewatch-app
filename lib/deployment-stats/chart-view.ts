// lib/deployment-stats/chart-view.ts
// Pure view-model helpers for the Deployment Statistics charts (design 2026-10-30,
// T5a): how a shaped series turns into hatched/hollow estimate marks, import-day
// reference lines, the "not yet covered" band, provisional shading, tooltip lines
// and the extra table/CSV columns. Client-safe, no React, no clock — every day
// ("provisional from", the import run days) arrives as an argument.
//
// Presence conventions (chart-data.ts): a stacked dim has an estimated part when
// `${dim}__est` is a positive number; an era point has one when eraEstimate(p, era)
// carries the flag (a net of two cancelling estimates is 0 and STILL estimated).
// An exact series produces none of the extras, so exact charts keep today's shape.

import { dayMonthPht } from '@/lib/datetime/day-month-pht'
import { addDaysPHT } from '@/lib/datetime/pht'
import {
  ERA_KEYS, EST_SUFFIX, eraEstimate, estKey, stackedEstimated, stackedHasEstimate,
  type BucketInfo, type EraKey, type EraPoint, type StackedRow,
} from './chart-data'
import { coverageFor, type MetricQuality } from './coverage'
import { formatStatValue, roundHalfUp } from './format'
import { bucketLength, monthStart, round4, weekStart } from './shape'
import type { Granularity, ImportStateRow } from './types'

/** Legend key of a chart whose bars carry import estimates. */
export const ESTIMATE_BAR_KEY_TEXT = 'Hatched = estimated from roster import'
/** Legend key of a bar chart with a line over it (the diverging movements chart): the line's
 *  estimated points are hollow, the bars' estimated parts hatched — one key names both. */
export const ESTIMATE_BAR_MARKER_KEY_TEXT = 'Hatched bar or hollow marker = estimated from roster import'
/** Legend key of a chart that draws at least one import line (the thin vertical rules). */
export const IMPORT_LINE_KEY_TEXT = 'Thin line = import day'
/** Legend key of a line chart whose points carry import estimates. */
export const ESTIMATE_MARKER_KEY_TEXT = 'Hollow marker = estimated from roster import'
/** Legend key of a chart that draws a "not yet covered" band: the band's own label shortens or drops on a
 *  long range, so the legend always names the shading. */
export const AWAITING_KEY_TEXT = 'Shaded = not yet covered by an import'
/** Legend key of a chart that draws the provisional shading (the label can shorten or drop the same way). */
export const PROVISIONAL_KEY_TEXT = 'Lighter shading = provisional (late filings still to come)'
/** Label of the band over buckets no roster import has covered yet. */
export const AWAITING_LABEL = 'Not yet covered by an import'
/** Label of the shading over the last days of late-filed metrics (U8). */
export const PROVISIONAL_LABEL = 'Provisional'

// ── The coverage chip (U2) ──────────────────────────────────────────────────

/** Chip text of each quality: the registry's `full` with a note is the "Caveat" chip. */
export const COVERAGE_QUALITY_LABEL: Record<MetricQuality, string> = {
  partial: 'Partial data',
  sheet_only: 'Sheet era only',
  full: 'Caveat',
}
/** Worst first: a sheet-only metric has no app data at all, a partial one has some, a caveat-only metric has all. */
const COVERAGE_QUALITY_RANK: Record<MetricQuality, number> = { sheet_only: 0, partial: 1, full: 2 }

/** One caveat of the chip's popover: every metric (label) it covers, where the number comes from, the note. */
export type CoverageCaveat = {
  quality: MetricQuality
  qualityLabel: string
  note: string | null
  /** Distinct "where this number comes from" lines of the metrics it covers. */
  sources: string[]
  metrics: Array<{ key: string; label: string }>
}

export type CoverageChipModel = {
  /** The chip's text: the worst quality's label, plus " ·n" when more than one distinct caveat remains. */
  label: string
  /** For assistive tech: the label spelled out ("Partial data — 3 data caveats"). */
  ariaLabel: string
  /** The worst quality across the keys. */
  quality: MetricQuality
  count: number
  /** Worst first (sheet_only, partial, caveat-only); within a quality, in the order the keys came. */
  caveats: CoverageCaveat[]
}

/** The ONE chip a card or row shows for `metricKeys`: metrics with nothing to say (quality 'full', no note)
 *  and unknown keys add nothing; identical quality+note pairs collapse into one caveat that names EVERY metric
 *  it covers (what `coverageChipKeys` collapses today, minus the lost metric names). null when no caveat. */
export function coverageChipModel(metricKeys: string[]): CoverageChipModel | null {
  const bySig = new Map<string, CoverageCaveat>()
  for (const key of metricKeys) {
    const coverage = coverageFor(key)
    if (!coverage) continue
    if (coverage.quality === 'full' && !coverage.note) continue
    const sig = `${coverage.quality}::${coverage.note ?? ''}`
    let caveat = bySig.get(sig)
    if (!caveat) {
      caveat = {
        quality: coverage.quality,
        qualityLabel: COVERAGE_QUALITY_LABEL[coverage.quality],
        note: coverage.note ?? null,
        sources: [],
        metrics: [],
      }
      bySig.set(sig, caveat)
    }
    if (!caveat.metrics.some((m) => m.key === key)) caveat.metrics.push({ key, label: coverage.label })
    if (!caveat.sources.includes(coverage.source)) caveat.sources.push(coverage.source)
  }
  if (bySig.size === 0) return null
  const caveats = [...bySig.values()].sort(
    (a, b) => COVERAGE_QUALITY_RANK[a.quality] - COVERAGE_QUALITY_RANK[b.quality],
  )
  const worst = caveats[0]
  const count = caveats.length
  return {
    label: count > 1 ? `${worst.qualityLabel} ·${count}` : worst.qualityLabel,
    ariaLabel: `${worst.qualityLabel} — ${count} data ${count === 1 ? 'caveat' : 'caveats'}`,
    quality: worst.quality,
    count,
    caveats,
  }
}

// ── Day labels ──────────────────────────────────────────────────────────────

/** "28 Oct" — day first, PHT calendar day of a 'YYYY-MM-DD' key (noon-UTC anchored). */
export function dayMonthLabel(day: string): string {
  return dayMonthPht(`${day}T12:00:00Z`) ?? day
}

/** "Import 28 Oct" — the reference-line label of one import run day. */
export function importDayLabel(day: string): string {
  return `Import ${dayMonthLabel(day)}`
}

/** The distinct import run days in `importState`, ascending. A window's run days are `first_run_day … run_day`; the
 *  state rows carry both ends of that range (the days between are not recorded), so each end gets its line. These are
 *  the days the import RAN, not the days the window ends on (`window_end`). */
export function importDaysFromState(importState: ImportStateRow[] | undefined): string[] {
  const out = new Set<string>()
  for (const s of importState ?? []) {
    if (s.run_day) out.add(s.run_day)
    if (s.run_day && s.first_run_day) out.add(s.first_run_day)
  }
  return [...out].sort()
}

// ── Buckets ─────────────────────────────────────────────────────────────────

/** First day of the bucket containing `day`. */
export function bucketStartOf(day: string, granularity: Granularity): string {
  return granularity === 'day' ? day : granularity === 'week' ? weekStart(day) : monthStart(day)
}

/** Last day of the bucket that starts on `bucketStart`. */
export function bucketEndOf(bucketStart: string, granularity: Granularity): string {
  return addDaysPHT(bucketStart, bucketLength(bucketStart, granularity) - 1)
}

/** Import run days that fall inside the drawn buckets, grouped per bucket (several
 *  several runs can share one month bucket): one reference line per `x`. `short` is the
 *  date alone ("24 Oct"), the label's fallback where "Import 24 Oct" has no room. */
export function importMarks(
  importDays: string[] | undefined, bucketDays: string[], granularity: Granularity,
): Array<{ x: string; days: string[]; label: string; short: string }> {
  const drawn = new Set(bucketDays)
  const byBucket = new Map<string, string[]>()
  for (const d of [...new Set(importDays ?? [])].sort()) {
    const x = bucketStartOf(d, granularity)
    if (!drawn.has(x)) continue
    byBucket.set(x, [...(byBucket.get(x) ?? []), d])
  }
  return [...byBucket.entries()]
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([x, days]) => {
      const short = days.map(dayMonthLabel).join(', ')
      return { x, days, label: `Import ${short}`, short }
    })
}

/** Contiguous runs of buckets with at least one awaiting day, as x1..x2 bucket keys
 *  (the band's edges). `buckets` must be in axis order. */
export function awaitingRanges(
  buckets: Array<{ day: string; awaiting: number }>,
): Array<{ x1: string; x2: string }> {
  const out: Array<{ x1: string; x2: string }> = []
  let open: { x1: string; x2: string } | null = null
  for (const b of buckets) {
    if (b.awaiting > 0) {
      if (open) open.x2 = b.day
      else {
        open = { x1: b.day, x2: b.day }
        out.push(open)
      }
    } else {
      open = null
    }
  }
  return out
}

/** The provisional band: from the bucket holding `provisionalFrom` to the last
 *  bucket. A day before the first bucket shades the whole axis; a day after the
 *  last bucket's end (or no day) shades nothing. */
export function provisionalRange(
  bucketDays: string[], provisionalFrom: string | null | undefined, granularity: Granularity,
): { x1: string; x2: string } | null {
  if (!provisionalFrom || bucketDays.length === 0) return null
  const first = bucketDays[0]
  const last = bucketDays[bucketDays.length - 1]
  if (provisionalFrom < first) return { x1: first, x2: last }
  if (provisionalFrom > bucketEndOf(last, granularity)) return null
  return { x1: bucketStartOf(provisionalFrom, granularity), x2: last }
}

/** "n of N days have data" for a partly observed week/month bucket; null when full,
 *  a single-day bucket, or unknown. */
export function coverageNote(observedDays: number | undefined, totalDays: number | undefined): string | null {
  if (observedDays === undefined || totalDays === undefined) return null
  if (totalDays <= 1 || observedDays >= totalDays) return null
  return `${observedDays} of ${totalDays} days have data`
}

/** The awaiting line of a tooltip: whole label when every day of the bucket awaits,
 *  "n of N days …" when only some do, null when none. */
export function awaitingNote(awaitingDays: number | undefined, totalDays: number | undefined): string | null {
  if (!awaitingDays || awaitingDays <= 0) return null
  const total = totalDays ?? 1
  if (awaitingDays >= total) return AWAITING_LABEL
  return `${awaitingDays} of ${total} days not yet covered by an import`
}

// ── Where the chart labels go ───────────────────────────────────────────────

/** Rough width of one character of a 12px label, in px (the labels are not measured: a pure
 *  estimate that errs slightly wide — about 0.57em against the ~0.47em of a typical sans). */
export const OVERLAY_LABEL_CHAR_PX = 6.8
/** Distance (px) from the plot's top to the first label row, and from an import line (or a band's
 *  edge) to the text hung beside it — the same on every row, so a lower row never drifts away from
 *  its line. The corner labels use it as the base of their Recharts `offset`. */
export const OVERLAY_LABEL_OFFSET_PX = 4
/** Extra distance (px) per label row down from the plot's top: one text line (12px font, ~14px
 *  tall) plus a little air, so two rows never touch. */
export const OVERLAY_ROW_STAGGER_PX = 16
/** Smallest clear space (px) kept between a label and any OTHER import's line, or another label on
 *  its row. */
export const OVERLAY_LABEL_GAP_PX = 6

/** How far below the plot's top a label on `row` (0 = topmost) is drawn; also the Recharts `offset`
 *  of a corner label on that row. */
export function overlayLabelOffset(row: number): number {
  return OVERLAY_LABEL_OFFSET_PX + row * OVERLAY_ROW_STAGGER_PX
}

/** Where one import line's text goes: which row, which side of the line ('left' = text ends 4px
 *  before the line, 'right' = text starts 4px after it), and which wording — the full "Import 24 Oct"
 *  or, when that has no room, just the date "24 Oct". */
export type OverlayLabelPlacement = { row: number; side: 'left' | 'right'; text: 'full' | 'short' }

/** The wordings of the "not yet covered" band's label, longest first. */
export type AwaitingWording = 'full' | 'short' | 'pending'
export const AWAITING_LABEL_SHORT = 'Not yet covered'
export const AWAITING_LABEL_PENDING = 'Pending'
export const AWAITING_WORDINGS: ReadonlyArray<readonly [AwaitingWording, string]> = [
  ['full', AWAITING_LABEL],
  ['short', AWAITING_LABEL_SHORT],
  ['pending', AWAITING_LABEL_PENDING],
]
/** The text of one wording of the band label. */
export function awaitingWordingText(w: AwaitingWording): string {
  return AWAITING_WORDINGS.find(([k]) => k === w)![1]
}

/** Where a "not yet covered" band's text goes: its row (0 = the top row) and wording. */
export type AwaitingLabelPlacement = { row: number; text: AwaitingWording }

/** The wordings of the provisional shading's label, longest first. */
export type ProvisionalWording = 'full' | 'short'
export const PROVISIONAL_LABEL_SHORT = 'Prov.'
export const PROVISIONAL_WORDINGS: ReadonlyArray<readonly [ProvisionalWording, string]> = [
  ['full', PROVISIONAL_LABEL],
  ['short', PROVISIONAL_LABEL_SHORT],
]
/** The text of one wording of the provisional label. */
export function provisionalWordingText(w: ProvisionalWording): string {
  return PROVISIONAL_WORDINGS.find(([k]) => k === w)![1]
}

/** Where the provisional shading's text goes: its row (0 = the top row) and wording. */
export type ProvisionalLabelPlacement = { row: number; text: ProvisionalWording }

/** What `placeOverlayLabels` decided. `awaiting` is parallel to the bands given (null = the label is
 *  dropped, the band is still drawn); `provisional` is null when there is no provisional shading OR its
 *  label is dropped (the shading is still drawn, the legend key names it). */
export type OverlayLabelLayout = {
  awaiting: Array<AwaitingLabelPlacement | null>
  provisional: ProvisionalLabelPlacement | null
  marks: Array<OverlayLabelPlacement | null>
}

/** Corner labels (band + provisional) live on the top rows; two rows are all they can ever need. */
const CORNER_ROWS = 2

/** Row, side and wording of every chart label, so none run over another, over an import line, or
 *  off the plot.
 *
 *  Rows count from the top of the plot. The CORNER labels are placed first and each is right-aligned
 *  at the right edge of its range, OVERLAY_LABEL_OFFSET_PX inside it: the "not yet covered" band's
 *  label (one per band), then the "Provisional" shading's. A corner label takes the first row whose
 *  existing labels it clears by OVERLAY_LABEL_GAP_PX — so the band's label gets row 0 and the
 *  provisional one, which sits over the same last days, the row below. The import-line labels use
 *  the rows after the corner rows that were actually used (all of them from row 0 when the band's
 *  label was dropped), so an import label never shares a row with a corner label.
 *
 *  The band's label is the long one (28 characters), and a band over the last few days of a long
 *  range is narrow — the last import's line is the band's left edge, and the older ones are a few
 *  px further left. So it tries, wording by wording, to fit between the lines: for each wording
 *  (the full "Not yet covered by an import", then "Not yet covered", then "Pending") it needs a
 *  span that lies inside the plot, runs through no import line (OVERLAY_LABEL_GAP_PX clear) and
 *  finds a free row; if no row is free the wording is shortened, and a band whose every wording
 *  fails keeps its shading and loses its text (the tooltip and the legend key name it). The Provisional
 *  label joins the same placement ("Provisional", then "Prov."): it goes where it clears every import
 *  line and the band's label, on the first corner row that is free, or is dropped.
 *
 *  Import marks are placed from the LATEST to the earliest: the latest import is the edge of the
 *  awaiting band, so it gets first pick. It takes the first import row, the next one back the
 *  second, and so on alternating. For each mark the full text is tried before the date alone, and
 *  within a wording the left of the line before the right; the first spot wins that (a) lies inside
 *  [0, plotWidthPx] and (b) does not reach within OVERLAY_LABEL_GAP_PX of ANY OTHER mark's line —
 *  lines are obstacles on every row, so a label never has a line running through its text. A mark
 *  with no such spot gets `null`: its line is still drawn, only the text is left out (the tooltip
 *  names the import). Text is never put outside the plot.
 *
 *  Import labels need no per-row bookkeeping: the alternation of rows is only for looks. Two labels
 *  on one row belong to marks at least two places apart in x order, so another mark's line always
 *  lies between them — and rule (b) keeps that line out of both texts, so they cannot touch.
 *
 *  Widths and x positions are estimates (see OVERLAY_LABEL_CHAR_PX); `plotWidthPx` is the caller's
 *  best figure for the plot width — the chart minus its y axis and BOTH margins, the right one
 *  included when a threshold's label widened it. A mark whose `x` is not one of `days` gets `null`.
 *  Marks come back in the order given. */
export function placeOverlayLabels(o: {
  /** `short` = the date alone, tried when `label` has no room. */
  marks: Array<{ x: string; label: string; short?: string }>
  /** Bucket keys in axis order. */
  days: string[]
  /** The "not yet covered" bands as x1..x2 bucket keys (awaitingRanges), in axis order. */
  awaiting?: Array<{ x1: string; x2: string }>
  /** The provisional shading as x1..x2 bucket keys (provisionalRange), or null. */
  provisional?: { x1: string; x2: string } | null
  plotWidthPx: number
}): OverlayLabelLayout {
  const indexOf = new Map(o.days.map((d, i) => [d, i]))
  const lastIndex = o.days.length - 1
  const lineX = (x: string): number | null => {
    const idx = indexOf.get(x)
    if (idx === undefined) return null
    return lastIndex > 0 ? (idx / lastIndex) * o.plotWidthPx : 0
  }

  const lineXs = o.marks.map((m) => lineX(m.x))
  /** True when the span, widened by the gap, takes in the line of a mark other than `self`. */
  const crossesOtherLine = (self: number, span: [number, number]) =>
    lineXs.some((lx, j) => j !== self && lx !== null
      && span[0] - OVERLAY_LABEL_GAP_PX < lx && lx < span[1] + OVERLAY_LABEL_GAP_PX)

  // ── corner labels: right-aligned in their range, on the first row that clears the others ──
  const cornerSpans: Array<Array<[number, number]>> = Array.from({ length: CORNER_ROWS }, () => [])
  const freeCornerRow = (span: [number, number]): number | null => {
    const row = cornerSpans.findIndex((spans) =>
      spans.every(([a, b]) => span[1] + OVERLAY_LABEL_GAP_PX <= a || span[0] - OVERLAY_LABEL_GAP_PX >= b))
    return row < 0 ? null : row
  }
  /** Where the text of a label of `chars` characters ends: OVERLAY_LABEL_OFFSET_PX inside the range's right edge. */
  const rightAligned = (range: { x2: string }, chars: number): [number, number] | null => {
    const edge = lineX(range.x2)
    if (edge === null) return null
    const end = edge - OVERLAY_LABEL_OFFSET_PX
    return [end - chars * OVERLAY_LABEL_CHAR_PX, end]
  }

  const awaiting: Array<AwaitingLabelPlacement | null> = (o.awaiting ?? []).map((band) => {
    for (const [text, words] of AWAITING_WORDINGS) {
      const span = rightAligned(band, words.length)
      if (!span || span[0] < 0 || crossesOtherLine(-1, span)) continue
      const row = freeCornerRow(span)
      if (row === null) continue
      cornerSpans[row].push(span)
      return { row, text }
    }
    return null
  })

  let provisional: ProvisionalLabelPlacement | null = null
  if (o.provisional) {
    for (const [text, words] of PROVISIONAL_WORDINGS) {
      const span = rightAligned(o.provisional, words.length)
      if (!span || span[0] < 0 || crossesOtherLine(-1, span)) continue
      const row = freeCornerRow(span)
      if (row === null) continue
      cornerSpans[row].push(span)
      provisional = { row, text }
      break
    }
  }

  // The import rows start under the lowest corner row that holds a label.
  const base = cornerSpans.reduce((acc, spans, row) => (spans.length > 0 ? row + 1 : acc), 0)

  // ── import labels ──
  const marks: Array<OverlayLabelPlacement | null> = o.marks.map(() => null)
  const latestFirst = o.marks
    .map((m, i) => ({ i, x: lineX(m.x) }))
    .filter((e): e is { i: number; x: number } => e.x !== null)
    .sort((a, b) => b.x - a.x || b.i - a.i)

  latestFirst.forEach(({ i, x }, rank) => {
    const { label, short } = o.marks[i]
    const wordings: Array<['full' | 'short', string]> = [['full', label]]
    if (short && short !== label) wordings.push(['short', short])
    const row = base + (rank % 2)
    for (const [text, words] of wordings) {
      const width = words.length * OVERLAY_LABEL_CHAR_PX
      for (const side of ['left', 'right'] as const) {
        const span: [number, number] = side === 'left'
          ? [x - OVERLAY_LABEL_OFFSET_PX - width, x - OVERLAY_LABEL_OFFSET_PX]
          : [x + OVERLAY_LABEL_OFFSET_PX, x + OVERLAY_LABEL_OFFSET_PX + width]
        if (span[0] < 0 || span[1] > o.plotWidthPx || crossesOtherLine(i, span)) continue
        marks[i] = { row, side, text }
        return
      }
    }
  })

  return { awaiting, provisional, marks }
}

// ── Labels outside the plot (a horizontal reference line's label, U13) ──────

/** Longest line (characters) of a reference-line label drawn OUTSIDE the plot, to its right: longer
 *  labels wrap onto more lines rather than widening the margin further. */
export const OUTSIDE_LABEL_MAX_CHARS = 12
/** Clear space (px) kept between an outside label and the chart's right edge. */
export const OUTSIDE_LABEL_EDGE_PX = 2

/** The lines an outside label is drawn on. The label breaks at its " — " (or " – ") separator FIRST, so
 *  "Watch level — 3 exits/day" reads "Watch level" / "3 exits/day" and no line starts with the dash (the separator
 *  itself is dropped: the line break says what it did); then each clause is whole words, greedily packed up to
 *  `maxChars` characters (a word longer than that keeps a line of its own — words are never split). */
export function wrapOverlayLabel(text: string, maxChars: number = OUTSIDE_LABEL_MAX_CHARS): string[] {
  const lines: string[] = []
  for (const clause of text.split(/\s+[—–]\s+/)) {
    let current: string | undefined
    for (const word of clause.split(/\s+/).filter(Boolean)) {
      if (current !== undefined && current.length + 1 + word.length <= maxChars) current = `${current} ${word}`
      else {
        if (current !== undefined) lines.push(current)
        current = word
      }
    }
    if (current !== undefined) lines.push(current)
  }
  return lines
}

/** The width (px) the chart's right margin must have for these outside labels to fit — the widest
 *  wrapped line at OVERLAY_LABEL_CHAR_PX, the 4px between plot and text, and a little air at the
 *  edge. 0 when there are none. The SAME figure widens the chart's margin and shrinks the plot width
 *  the overlay labels are laid out for. */
export function outsideLabelGutterPx(labels: string[]): number {
  const widest = Math.max(0, ...labels.flatMap((l) => wrapOverlayLabel(l).map((line) => line.length)))
  if (widest === 0) return 0
  return Math.ceil(widest * OVERLAY_LABEL_CHAR_PX + OVERLAY_LABEL_OFFSET_PX + OUTSIDE_LABEL_EDGE_PX)
}


// ── A fitted y axis (U7) ─────────────────────────────────────────────────────

export type NiceDomain = {
  min: number
  max: number
  /** Every step from `min` to `max`: the FIRST tick is the minimum, so the axis labels where it starts. */
  ticks: number[]
}

/** A y domain for a line chart that does not start at zero: `[min, max]` padded by at least 5 % of the span
 *  on each side, then widened outward to multiples of a 1 / 2 / 5 × 10ⁿ step — the smallest step that keeps
 *  the axis to at most `maxIntervals` (6) intervals. Data that never goes negative never gets a negative
 *  minimum. `integer` keeps the step a whole number (counts); a flat series is padded by 5 % of its value
 *  (at least 1). */
export function niceDomain(
  min: number, max: number, opts: { integer?: boolean; maxIntervals?: number } = {},
): NiceDomain {
  const maxIntervals = opts.maxIntervals ?? 6
  const lo = Math.min(min, max)
  const hi = Math.max(min, max)
  if (!Number.isFinite(lo) || !Number.isFinite(hi)) return { min: 0, max: 1, ticks: [0, 1] }
  const span = hi - lo
  const pad = span > 0 ? span * 0.05 : Math.max(Math.abs(hi) * 0.05, 1)
  const floor = lo >= 0 ? Math.max(0, lo - pad) : lo - pad
  const ceiling = hi + pad
  const clean = (v: number) => Number(v.toPrecision(12))
  const exp0 = Math.floor(Math.log10(Math.max((ceiling - floor) / maxIntervals, Number.MIN_VALUE)))
  for (let exp = exp0 - 1; exp < exp0 + 40; exp++) {
    for (const mantissa of [1, 2, 5]) {
      const step = mantissa * 10 ** exp
      if (opts.integer && step < 1) continue
      const first = Math.floor(floor / step + 1e-9)
      const last = Math.ceil(ceiling / step - 1e-9)
      if (last - first > maxIntervals) continue
      const ticks = Array.from({ length: last - first + 1 }, (_, i) => clean((first + i) * step))
      return { min: ticks[0], max: ticks[ticks.length - 1], ticks }
    }
  }
  return { min: clean(floor), max: clean(ceiling), ticks: [clean(floor), clean(ceiling)] }
}

// ── 7-day rolling average (A1) ──────────────────────────────────────────────

export const ROLLING_WINDOW_DAYS = 7
export const ROLLING_AVERAGE_LABEL = '7-day average'
/** Under a provisional average figure in the tooltip. */
export const ROLLING_AVERAGE_PROVISIONAL_NOTE = 'Includes days not yet covered by an import'
/** Wide-row key of the settled part of the average line. */
export const ROLLING_AVERAGE_KEY = 'rolling_avg'
/** Wide-row key of the provisional (dashed) part: the provisional points plus the settled point before the first
 *  one, so the dashed stretch joins the solid one. */
export const ROLLING_AVERAGE_PROVISIONAL_KEY = 'rolling_avg__prov'

/** One shaped day as the average reads it. */
export type RollingDayPoint = {
  day: string
  /** The day's stacked total; null = nothing observed (absent is NOT zero). */
  total: number | null
  /** The total includes an import estimate. */
  estimated?: boolean
  /** The day is still awaiting an import. */
  awaiting?: boolean
}

export type RollingAveragePoint = {
  day: string
  /** The mean of the 7 days ending on `day`; null when fewer than 7 of them were observed. */
  value: number | null
  /** Any of the 7 days carries an import estimate (including lead-in days). */
  hasEstimate: boolean
  /** Any of the 7 days — a lead-in day included — is awaiting an import: the line is dashed here. */
  provisional: boolean
}
/** The series a flow chart's `rollingAverage` prop takes: one point per day of the chart's rows. */
export type RollingAverageSeries = RollingAveragePoint[]

/** Day points of a stacked chart at DAY granularity: the total of `dimKeys` per row (null when none of them has
 *  a value), whether an estimate is in it, and — from the chart's bucket info — whether the day awaits an import. */
export function stackedDayPoints(rows: StackedRow[], dimKeys: string[], info?: BucketInfo[]): RollingDayPoint[] {
  return rows.map((row, i) => {
    const present = dimKeys.filter((k) => row[k] != null)
    return {
      day: row.day,
      total: present.length === 0 ? null : round4(present.reduce((sum, k) => sum + (row[k] as number), 0)),
      estimated: dimKeys.some((k) => stackedHasEstimate(row, k)),
      awaiting: (info?.[i]?.awaitingDays ?? 0) > 0,
    }
  })
}

/** The average of the stacked total over the `window` (7) calendar days ending on each point's day.
 *  `leadIn` = the shaped points of the days before the range, so its first day has a full window. A window
 *  with fewer than `window` OBSERVED days (a missing day, a pre-floor gap) yields a null value — never a
 *  partial average; a 0 IS observed. `hasEstimate` / `provisional` come from every day of the window, lead-in
 *  days included. One output per input point, in order. Day granularity only. */
export function rollingAverage(
  points: RollingDayPoint[], opts: { window?: number; leadIn?: RollingDayPoint[] } = {},
): RollingAverageSeries {
  const window = opts.window ?? ROLLING_WINDOW_DAYS
  const byDay = new Map<string, RollingDayPoint>()
  for (const p of opts.leadIn ?? []) byDay.set(p.day, p)
  for (const p of points) byDay.set(p.day, p)
  return points.map((p) => {
    let sum = 0
    let observed = 0
    let hasEstimate = false
    let provisional = false
    for (let back = 0; back < window; back++) {
      const d = byDay.get(back === 0 ? p.day : addDaysPHT(p.day, -back))
      if (!d) continue
      if (d.awaiting) provisional = true
      if (d.estimated) hasEstimate = true
      if (d.total === null) continue
      observed++
      sum += d.total
    }
    return { day: p.day, value: observed === window ? round4(sum / window) : null, hasEstimate, provisional }
  })
}

/** The two drawn parts of the average line, parallel to `avg`: the solid line where the window is settled, the
 *  dashed one where it is provisional — which also holds the settled point on either side of a provisional
 *  stretch (the one just before it and the one just after it), so the two meet at both ends. */
export function rollingAverageLineData(
  avg: RollingAverageSeries,
): Array<{ settled: number | null; provisional: number | null }> {
  const provisionalAt = (i: number) => {
    const q = avg[i]
    return q !== undefined && q.value !== null && q.provisional
  }
  return avg.map((p, i) => {
    if (p.value === null) return { settled: null, provisional: null }
    if (p.provisional) return { settled: null, provisional: p.value }
    return { settled: p.value, provisional: provisionalAt(i - 1) || provisionalAt(i + 1) ? p.value : null }
  })
}

// ── Which import an estimate came from ──────────────────────────────────────

/** The import runs whose spread window touches the bucket starting `bucketStart`.
 *  A run covers the days after the previous run up to its own day, so these are the
 *  runs from the first one on/after the bucket's start up to (and including) the
 *  first one on/after its end. `importDays` need not be sorted; [] when none. */
export function importsCovering(
  importDays: string[] | undefined, bucketStart: string, granularity: Granularity,
): string[] {
  const end = bucketEndOf(bucketStart, granularity)
  const runs = [...new Set(importDays ?? [])].sort()
  const out: string[] = []
  for (const r of runs) {
    if (r < bucketStart) continue
    out.push(r)
    if (r >= end) break
  }
  return out
}

/** "the 28 Oct import" / "the 22 Oct and 28 Oct imports" / "the roster import" (none known). */
export function importPhrase(runs: string[]): string {
  if (runs.length === 0) return 'the roster import'
  const labels = runs.map(dayMonthLabel)
  if (labels.length === 1) return `the ${labels[0]} import`
  return `the ${labels.slice(0, -1).join(', ')} and ${labels[labels.length - 1]} imports`
}

/** "≈4.8 estimated from the 28 Oct import" — `estimated` is the estimated part. */
export function estimateNote(
  estimated: number, importDays: string[] | undefined, bucketStart: string, granularity: Granularity,
): string {
  const amount = formatStatValue(estimated, { hasEstimate: true, style: 'locale' })
  return `${amount} estimated from ${importPhrase(importsCovering(importDays, bucketStart, granularity))}`
}

// ── Stacked series ──────────────────────────────────────────────────────────

/** Exact + estimated halves of one dim of a wide row. `total` is the row's own
 *  number (what the stack draws up to); `exact` is null when the dim is absent. */
export function splitStackedPart(
  row: StackedRow, dim: string,
): { total: number | null; exact: number | null; estimated: number } {
  const total = row[dim] ?? null
  if (total === null) return { total: null, exact: null, estimated: 0 }
  const estimated = Math.min(Math.max(stackedEstimated(row, dim), 0), Math.max(total, 0))
  return { total, exact: round4(total - estimated), estimated }
}

/** Key of the drawn exact part of a dim when the chart splits exact/estimated. */
export function exactKey(dim: string): string {
  return `${dim}__exact`
}

/** Rows as a DIVERGING chart draws them: the named dims (and their exact / estimated pieces) negated, so
 *  their bars hang below the zero line. The rows a tooltip, table or CSV read stay positive — "Out 12",
 *  never "-12" — so only the chart's own data goes through this. Absent stays absent; 0 stays 0 (not -0). */
export function withNegatedDims(rows: StackedRow[], keys: string[]): StackedRow[] {
  if (keys.length === 0) return rows
  const negated = keys.flatMap((k) => [k, exactKey(k), estKey(k)])
  return rows.map((r) => {
    const out: StackedRow = { ...r }
    for (const k of negated) {
      const v = r[k]
      if (v != null) out[k] = v === 0 ? 0 : -v
    }
    return out
  })
}

/** True when any dim of any row carries an import estimate (drives the hatch + key). */
export function stackedChartHasEstimate(rows: StackedRow[], dims: Array<{ key: string }>): boolean {
  return rows.some((r) => dims.some((d) => stackedEstimated(r, d.key) > 0))
}

/** Rows ready for the hatched stack: each present dim gets `${dim}__exact` and a
 *  numeric `${dim}__est` (0 when that bucket is exact, so a stacked area stays
 *  continuous instead of breaking where only some buckets carry an estimate). An
 *  absent dim stays absent. Only called for charts with estimates; an exact chart
 *  draws `rows` unchanged. Tooltips and tables read the ORIGINAL rows. */
export function withExactParts(rows: StackedRow[], dims: Array<{ key: string }>): StackedRow[] {
  return rows.map((r) => {
    const out: StackedRow = { ...r }
    for (const d of dims) {
      const part = splitStackedPart(r, d.key)
      out[exactKey(d.key)] = part.exact
      if (part.total !== null) out[estKey(d.key)] = part.estimated
    }
    return out
  })
}

export type TooltipLine = {
  key: string
  label: string
  color: string
  /** The figure as printed: "≈6.8" for an estimated value, grouped digits otherwise. */
  text: string
  /** Sub-lines under the figure ("≈4.8 estimated from the 28 Oct import", "3 of 7 days have data"). */
  notes: string[]
}

export type TooltipModel = {
  title: string
  lines: TooltipLine[]
  /** Bucket-level lines under all figures ("Not yet covered by an import"). */
  notes: string[]
}

/** Exact values print as before (`toLocaleString()` = up to 3 decimals). */
const EXACT_FRACTION_DIGITS = 3

export function stackedTooltipModel(opts: {
  row: StackedRow
  dims: Array<{ key: string; label: string; color: string }>
  /** SIGNED series drawn as a line over the bars (the diverging chart's Net). Printed after the
   *  dims with an explicit "+" on a gain; their `${key}__est` is the signed estimated part, present
   *  (even at 0) when the figure is ≈. */
  lineDims?: Array<{ key: string; label: string; color: string }>
  /** The 7-day average of this bucket (day granularity): one more row, "7-day average ≈4.3". */
  average?: { label: string; color: string; point: RollingAveragePoint | undefined }
  info?: BucketInfo
  importDays?: string[]
  granularity?: Granularity
}): TooltipModel {
  const { row, dims, info, importDays } = opts
  const granularity = opts.granularity ?? 'day'
  const lines: TooltipLine[] = []
  for (const d of dims) {
    const part = splitStackedPart(row, d.key)
    if (part.total === null) continue
    const hasEstimate = part.estimated > 0
    lines.push({
      key: d.key,
      label: d.label,
      color: d.color,
      text: formatStatValue(part.total, {
        hasEstimate, style: 'locale', maximumFractionDigits: EXACT_FRACTION_DIGITS,
      }),
      notes: hasEstimate ? [estimateNote(part.estimated, importDays, row.day, granularity)] : [],
    })
  }
  for (const d of opts.lineDims ?? []) {
    const value = row[d.key] ?? null
    if (value === null) continue
    const estimated = row[estKey(d.key)] ?? null
    const hasEstimate = estimated !== null
    // "+" only on a gain that survives the rounding the text applies (an ≈0.04 reads "≈0", not "≈+0")
    const gain = (hasEstimate ? roundHalfUp(value, 1) : value) > 0
    lines.push({
      key: d.key,
      label: d.label,
      color: d.color,
      text: formatStatValue(value, {
        hasEstimate, style: 'locale', maximumFractionDigits: EXACT_FRACTION_DIGITS, prefix: gain ? '+' : '',
      }),
      notes: hasEstimate ? [estimateNote(estimated, importDays, row.day, granularity)] : [],
    })
  }
  const avg = opts.average?.point
  if (opts.average && avg && avg.value !== null) {
    lines.push({
      key: ROLLING_AVERAGE_KEY,
      label: opts.average.label,
      color: opts.average.color,
      text: formatStatValue(avg.value, { hasEstimate: avg.hasEstimate, style: 'locale', maximumFractionDigits: 1 }),
      notes: avg.provisional ? [ROLLING_AVERAGE_PROVISIONAL_NOTE] : [],
    })
  }
  const notes = [
    awaitingNote(info?.awaitingDays, info?.totalDays),
    coverageNote(info?.observedDays, info?.totalDays),
  ].filter((n): n is string => n !== null)
  return { title: row.day, lines, notes }
}

// ── Era (line) series ───────────────────────────────────────────────────────

/** The estimated-part companion of an era channel key: `${seriesKey}_${era}__est`. */
export function eraEstKey(seriesKey: string, era: EraKey): string {
  return `${seriesKey}_${era}${EST_SUFFIX}`
}

export type EraRow = { day: string } & Record<string, number | null>

/** One row per day of the sorted UNION of every series' days (a day only one series
 *  carries reads null for the others — an honest gap). Each channel is keyed
 *  `${key}_${era}`; a channel whose point carries an import estimate also gets
 *  `${key}_${era}__est` (the estimated part — 0 for cancelling estimates, so presence
 *  is the flag). Exact series produce exactly the old rows. */
export function mergeEraRows(series: Array<{ key: string; points: EraPoint[] }>): EraRow[] {
  if (series.length === 0) return []
  const daySet = new Set<string>()
  for (const s of series) for (const p of s.points) daySet.add(p.day)
  const days = [...daySet].sort()
  const byDay = series.map((s) => new Map(s.points.map((p) => [p.day, p])))
  return days.map((day) => {
    // `as never`: the `{ day } & Record<string, number | null>` intersection can't be
    // satisfied by a literal that only assigns `day` up front (same escape as buildStackedSeries).
    const row: EraRow = { day } as never
    series.forEach((s, i) => {
      const p = byDay[i].get(day)
      for (const era of ERA_KEYS) {
        row[`${s.key}_${era}`] = p?.[era] ?? null
        if (p && p[era] !== null) {
          const e = eraEstimate(p, era)
          if (e.hasEstimate || e.estimated !== 0) row[eraEstKey(s.key, era)] = e.estimated
        }
      }
    })
    return row
  })
}

/** True when a row carries an estimate for the channel (hollow marker). */
export function eraRowIsEstimated(row: Record<string, number | null | undefined> | undefined, seriesKey: string, era: EraKey): boolean {
  return row?.[eraEstKey(seriesKey, era)] != null
}

/** True when the value at `i` is a lone reading: it has a value, and the value before it and the one after it are
 *  both null / missing (or it sits at an end of the run). A line (connectNulls=false) draws no segment for it, and
 *  with `dot={false}` nothing at all — so the chart paints a small dot for exactly these. `values` is ONE channel's
 *  column of the merged rows (`rows.map((r) => r[dataKey])`), in axis order. */
export function isIsolatedPoint(values: ReadonlyArray<number | null | undefined>, i: number): boolean {
  const has = (j: number) => j >= 0 && j < values.length && values[j] != null
  return has(i) && !has(i - 1) && !has(i + 1)
}

/** The days whose value in the `dataKey` channel of `rows` is a lone reading (isIsolatedPoint over that
 *  column, in axis order) — the points a line draws no segment for, which get a dot instead. `bridgedBy` names
 *  a second channel that shares points with this one: a day it also carries is on one of ITS segments (the
 *  dashed stretch of a 7-day average starts at a settled point), so it is not lone and gets no dot. */
export function isolatedDays(
  rows: ReadonlyArray<{ day: string } & Record<string, unknown>>, dataKey: string, bridgedBy?: string,
): Set<string> {
  const values = rows.map((r) => r[dataKey] as number | null | undefined)
  return new Set(
    rows
      .filter((r, i) => isIsolatedPoint(values, i) && (bridgedBy === undefined || r[bridgedBy] == null))
      .map((r) => r.day),
  )
}

/** True when any series point carries an estimate on any channel. */
export function eraChartHasEstimate(series: Array<{ points: EraPoint[] }>): boolean {
  return series.some((s) => s.points.some((p) => ERA_KEYS.some((era) => {
    if (p[era] === null) return false
    const e = eraEstimate(p, era)
    return e.hasEstimate || e.estimated !== 0
  })))
}

/** Per bucket of the merged axis: awaiting days (max across series) and the days
 *  the bucket spans (1 for day granularity). Drives the band and its tooltip line. */
export function eraAxisInfo(
  series: Array<{ points: EraPoint[] }>, days: string[],
): Array<{ day: string; awaitingDays: number; totalDays: number }> {
  const awaiting = new Map<string, number>()
  const total = new Map<string, number>()
  for (const s of series) {
    for (const p of s.points) {
      if (p.awaitingDays) awaiting.set(p.day, Math.max(awaiting.get(p.day) ?? 0, p.awaitingDays))
      if (p.totalDays) total.set(p.day, p.totalDays)
    }
  }
  return days.map((day) => ({ day, awaitingDays: awaiting.get(day) ?? 0, totalDays: total.get(day) ?? 1 }))
}

export function eraTooltipModel(opts: {
  day: string
  lines: Array<{ key: string; label: string; color: string; era: EraKey; point?: EraPoint }>
  importDays?: string[]
  granularity?: Granularity
  allowDecimals?: boolean
}): TooltipModel {
  const granularity = opts.granularity ?? 'day'
  const lines: TooltipLine[] = []
  let awaiting = 0
  let awaitingTotal = 1
  for (const l of opts.lines) {
    const p = l.point
    if (!p) continue
    if (p.awaitingDays && p.awaitingDays >= awaiting) {
      awaiting = p.awaitingDays
      awaitingTotal = p.totalDays ?? 1
    }
    const value = p[l.era]
    if (value === null) continue
    const e = eraEstimate(p, l.era)
    const hasEstimate = e.hasEstimate || e.estimated !== 0
    const notes: string[] = []
    if (hasEstimate) notes.push(estimateNote(e.estimated, opts.importDays, p.day, granularity))
    const cov = coverageNote(p.observedDays, p.totalDays)
    if (cov) notes.push(cov)
    lines.push({
      key: l.key,
      label: l.label,
      color: l.color,
      text: formatStatValue(value, { hasEstimate, style: 'locale', maximumFractionDigits: EXACT_FRACTION_DIGITS }),
      notes,
    })
  }
  const note = awaitingNote(awaiting, awaitingTotal)
  return { title: opts.day, lines, notes: note ? [note] : [] }
}

// ── Table / CSV columns ─────────────────────────────────────────────────────

export type TableColumn = {
  key: string
  label: string
  /** Row key holding this column's import-estimated part. The "(of which estimated)" column
   *  appears only when some row has a number there. */
  estimatedKey?: string
}

export const AWAITING_COLUMN_LABEL = 'Awaiting import (days)'
export const COVERAGE_COLUMN_LABEL = 'Days with data'

function anyNumber(rows: Array<Record<string, unknown>>, key: string, positiveOnly = false): boolean {
  return rows.some((r) => {
    const v = r[key]
    return typeof v === 'number' && Number.isFinite(v) && (!positiveOnly || v > 0)
  })
}

function anyText(rows: Array<Record<string, unknown>>, key: string): boolean {
  return rows.some((r) => typeof r[key] === 'string' && (r[key] as string).length > 0)
}

/** The columns a chart's table view AND CSV show: the declared columns, each
 *  followed by "<label> (of which estimated)" when its `estimatedKey` has data, then
 *  "Awaiting import (days)" when any bucket awaits an import and "Days with data"
 *  when any bucket is partial. A chart with none of those gets its declared
 *  columns back unchanged — exact exports stay byte-identical. */
export function expandTableColumns(
  columns: TableColumn[],
  rows: Array<Record<string, unknown>>,
  keys: { awaitingKey?: string; coverageKey?: string } = {},
): Array<{ key: string; label: string }> {
  const out: Array<{ key: string; label: string }> = []
  for (const c of columns) {
    out.push({ key: c.key, label: c.label })
    if (c.estimatedKey && anyNumber(rows, c.estimatedKey)) {
      out.push({ key: c.estimatedKey, label: `${c.label} (of which estimated)` })
    }
  }
  const awaitingKey = keys.awaitingKey ?? 'awaiting'
  if (anyNumber(rows, awaitingKey, true)) out.push({ key: awaitingKey, label: AWAITING_COLUMN_LABEL })
  const coverageKey = keys.coverageKey ?? 'days_with_data'
  if (anyText(rows, coverageKey)) out.push({ key: coverageKey, label: COVERAGE_COLUMN_LABEL })
  return out
}

/** Declared table columns of a stacked chart: Day, then one per dim (each with its
 *  `${dim}__est` as the optional estimated column). */
export function stackedTableColumns(dims: Array<{ key: string; label: string }>): TableColumn[] {
  return [
    { key: 'day', label: 'Day' },
    ...dims.map((d) => ({ key: d.key, label: d.label, estimatedKey: estKey(d.key) })),
  ]
}

/** Table/CSV rows of a stacked chart: the wide rows plus, per bucket, `awaiting`
 *  (days awaiting an import, omitted when 0) and `days_with_data` ("3 of 7", only
 *  when partial) from `stackedBucketInfo`. Without `info` the rows are returned as is. */
export function stackedTableRows(
  rows: StackedRow[], info?: BucketInfo[],
): Array<Record<string, string | number | null>> {
  if (!info) return rows
  return rows.map((r, i) => {
    const out: Record<string, string | number | null> = { ...r }
    const b = info[i]
    if (!b) return out
    if (b.awaitingDays > 0) out.awaiting = b.awaitingDays
    if (coverageNote(b.observedDays, b.totalDays)) out.days_with_data = `${b.observedDays} of ${b.totalDays}`
    return out
  })
}
