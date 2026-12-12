// lib/stats/basis.ts
// The basis/date contract, shared by BOTH statistics dashboards (Critical Incident and
// UIR). Pure -- no React, no Date locale, no Supabase.
//
// THE RULING (owner, 2026-09-11). The date it HAPPENED -- the incident / report date --
// is the default basis for every card on both dashboards. A card that genuinely measures
// STAFF WORK (turnaround, "decided within 24 h", the resolution flow,
// emailed-within-N-days) uses the ACTION date instead, and must declare that basis on the
// card face, in its table twin AND in its accessible summary. No card may pick a basis
// silently.
//
// Rejected alternatives, recorded so a later session does not re-litigate them:
// action-date-as-default (turns both dashboards into throughput reporting and breaks the
// client-facing counts), and per-card choice with labels only (leaves two cards on one
// dashboard reporting different totals for one period with nothing to tell them apart).
//
// WHY A CARD DECLARES RATHER THAN THE PAGE. The page keeps its Basis toggle -- "*default*
// basis" presupposes the alternatives exist -- but the toggle now moves COHORT cards only.
// A work card is pinned to its own action date whatever the toggle says, and a stock card
// has no window at all. That is what makes the two reconcilable: the reader can always see
// which question a card answered.

/** Every timestamp either dashboard can define a cohort by. */
export const DATE_BASES = ['incident', 'filed', 'resolved', 'emailed', 'submitted', 'decided'] as const
export type DateBasis = (typeof DATE_BASES)[number]

/**
 * What kind of thing a card measures. This is a property of the card, not a user setting,
 * and it is what the card declares.
 *
 *  cohort — rows whose PAGE-BASIS date falls in the window. The default.
 *  fixed  — rows on ONE named date whatever the page basis says, and not because the card
 *           measures staff work. Every "When" card is this: a calendar of incident days
 *           only reconciles with its own grid if membership and placement use the same
 *           date, and the one that answers "when did this happen" is the incident date.
 *  work   — rows whose own ACTION date falls in the window, fixed by the card.
 *  flow   — two or more series, each on its own date (or a stock).
 *  stock  — no date window at all: as of now. Non-date filters still apply.
 *  perRow — one row per measure, each naming its own basis (the targets card).
 */
export type BasisSpec =
  | { kind: 'cohort' }
  | { kind: 'fixed'; basis: DateBasis }
  | { kind: 'work'; basis: DateBasis }
  /**
   * `drill` is stated rather than inferred from `series`, because "which cohort does a
   * drill off this whole card belong to" is a judgement the series list cannot answer:
   * the CI flow card's drill belongs to its inflow, while the UIR waterfall's belongs to
   * the submitted-basis set the whole card is computed from, and a stock-only series
   * still drills to a stock.
   */
  | {
      kind: 'flow'
      series: { label: string; basis: DateBasis | 'stock' }[]
      drill: DateBasis | 'stock'
      /**
       * A drill step that lands on ONE series rather than on the whole card, and the
       * basis that series is drawn on. `drill` above answers "the card"; this answers
       * "this bar" — and on a flow card those are genuinely different cohorts, which is
       * the whole reason the card declares per series.
       *
       * The reported instance: the UIR waterfall's Approved and Rejected bars count what
       * was DECIDED in the window, but the card as a whole is computed from the forced
       * submitted-basis set, so a drill off those two bars re-queried on `submitted` and
       * returned what was FILED in the window — 3,978 on the bar against 3,536 in the
       * panel, measured on prod.
       *
       * `asOfNow` separates the two kinds of stock a series can be. The flow card's
       * "Open at end" is a LEVEL AT A PAST BOUNDARY — a case open at the end of August
       * and resolved since is one that bar counted — so its drill must not narrow to
       * currently-open. The lag card's "Awaiting email" is the opposite: it is the live
       * pile, exactly like the three Right-now cards, and describing it as a level at a
       * period boundary would be the confident wrong label this file exists to prevent.
       */
      seriesDrill?: { key: string; value: string; basis: DateBasis | 'stock'; label?: string; asOfNow?: boolean }[]
      /**
       * The page filter this card's own figures are computed WITHOUT, named for the
       * reader — the same field `stock` carries, and for the same reason: a card that
       * ignores a chip must say so, and a drill off it must ignore the chip too or the
       * panel answers a narrower question than the bar that was clicked.
       *
       * There is exactly ONE such axis per dashboard — UIR's status chips, CI's stage
       * chips — so each dashboard's `cardCohort` knows which param to neutralise from
       * the presence of this field alone. The UIR waterfall is the instance: its `bl`
       * CTE re-queries with all four statuses (20260911120000 l.225), so the Filed bar
       * reads 3,771 with the page chipped to `pending` while the drill opened 144
       * (prod, 2026-09-14).
       */
      ignores?: string
    }
  | { kind: 'stock'; ignores?: string }
  | { kind: 'perRow' }

export type BasisKind = BasisSpec['kind']

/** The short phrase that goes on a card face and into a breadcrumb. */
export const BASIS_PHRASE: Record<DateBasis, string> = {
  incident: 'by date of incident',
  filed: 'by date filed',
  resolved: 'by date resolved',
  emailed: 'by date emailed',
  submitted: 'by date submitted',
  decided: 'by date decided',
}

/**
 * The noun phrase used mid-sentence ("counted by <NOUN>").
 *
 * Exported so lib/stats/__tests__/basis.drill-declaration.test.ts can map a sentence back
 * to the basis it names, and assert it against the basis `cardCohort` actually queried on.
 * Hardcoding the strings there would let the two drift in exactly the way that test exists
 * to catch.
 */
export const BASIS_NOUN: Record<DateBasis, string> = {
  incident: 'the date the incident happened',
  filed: 'the date the report was filed',
  resolved: 'the date the case was resolved',
  emailed: 'the date the report was emailed to the client',
  submitted: 'the date the report was submitted',
  decided: 'the date the report was approved or rejected',
}

/**
 * The basis the ruling makes the default. A cohort card sitting on this one is on the
 * documented default, so it needs no line on its face -- it is not picking anything.
 */
export const DEFAULT_BASIS: DateBasis = 'incident'

export type BasisDeclaration = {
  /**
   * Short phrase for the card FACE. `null` for a cohort card on the default basis: that
   * card is not choosing a basis, it is inheriting the documented one, and putting the
   * same grey line under all thirty of them buys nothing. It becomes non-null the instant
   * anything deviates -- which is the case the ruling is actually about.
   */
  face: string | null
  /**
   * Full sentence for the table twin's caption AND the accessible summary. NEVER null:
   * a reader on the table twin or a screen reader gets the basis every time, so the
   * choice is never silent to them even when the face is clean.
   */
  sentence: string
}

/**
 * One derivation, three readers. `ChartCard` puts `face` under the title, `sentence` in
 * the table twin's `<caption>` and the same `sentence` at the head of the sr-only
 * summary -- so the card face, its table twin and its accessible text cannot disagree,
 * which is how the zero-denominator card came to say three different things (class A).
 */
export function declareBasis(spec: BasisSpec, pageBasis: DateBasis): BasisDeclaration {
  switch (spec.kind) {
    case 'cohort': {
      const onDefault = pageBasis === DEFAULT_BASIS
      return {
        face: onDefault ? null : BASIS_PHRASE[pageBasis],
        sentence: onDefault
          ? `Counted by ${BASIS_NOUN[pageBasis]} — the default basis for this dashboard.`
          : `Counted by ${BASIS_NOUN[pageBasis]}, because that is the basis selected for this page.`,
      }
    }
    case 'fixed':
      return {
        face: pageBasis === spec.basis ? null : BASIS_PHRASE[spec.basis],
        sentence: `Always counted by ${BASIS_NOUN[spec.basis]}, whatever basis the page is set to — so this card and its own grid always describe the same rows.`,
      }
    case 'work':
      return {
        face: BASIS_PHRASE[spec.basis],
        sentence: `Measures staff work, so it counts by ${BASIS_NOUN[spec.basis]} whatever basis the page is set to — not by the date the incident happened.`,
      }
    case 'flow': {
      const parts = spec.series.map((s) => (s.basis === 'stock' ? `${s.label.toLowerCase()} is a stock at the end of each period` : `${s.label.toLowerCase()} ${BASIS_PHRASE[s.basis]}`))
      const hasStock = spec.series.some((s) => s.basis === 'stock')
      // `spec.ignores` names the chip the card's own figures are computed without, per
      // dashboard — "the stage filter" was hardcoded here, which is CI's vocabulary and
      // was printing on the UIR waterfall's table twin and screen-reader summary.
      const ignored = spec.ignores ?? (hasStock ? 'the stage filter' : null)
      return {
        face: spec.series.map((s) => (s.basis === 'stock' ? `${s.label.toLowerCase()}: stock` : `${s.label.toLowerCase()}: ${BASIS_PHRASE[s.basis]}`)).join(' · '),
        sentence: `Each series is its own cohort on its own date: ${joinList(parts)}.${hasStock && ignored ? ` Every filter applies to the stock except the date window and ${ignored}, which a stock has no use for.` : ''}`,
      }
    }
    case 'stock':
      return {
        face: 'as of now · date filters do not apply',
        sentence: `A stock, not a period: it counts what is open as of now. Every filter applies except the date window${spec.ignores ? ` and ${spec.ignores}` : ''}.`,
      }
    case 'perRow':
      return {
        face: 'each row names its own date',
        sentence: 'Each row is measured on its own date — the Basis column names it, because these targets are not all on one cohort.',
      }
  }
}

/** The per-row label for a `perRow` card's Basis column. */
export function basisRowLabel(basis: DateBasis): string {
  return BASIS_PHRASE[basis].replace(/^by /, '')
}

function joinList(parts: string[]): string {
  if (parts.length <= 1) return parts[0] ?? ''
  return `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}`
}

/**
 * True when a drill off this card must NOT inherit the page's date window — either
 * because the card is a stock, or because it is a flow whose drill lands on one.
 * The drill layer asks this rather than switching on `kind` in three places.
 */
export function isStockSpec(spec: BasisSpec): boolean {
  return spec.kind === 'stock' || (spec.kind === 'flow' && spec.drill === 'stock')
}

/** The `ignores` note of a stock spec, for the drill layer's breadcrumb copy. */
export function stockIgnores(spec: BasisSpec): string | undefined {
  return spec.kind === 'stock' ? spec.ignores : undefined
}

/**
 * The basis a drill off this card must be re-queried on, or `null` to keep the page's.
 * A work, fixed or flow card's drill has to carry the card's own date, or the panel and
 * its CSV describe a different cohort from the card that was clicked (class B).
 */
export function drillBasis(spec: BasisSpec): DateBasis | null {
  if (spec.kind === 'work' || spec.kind === 'fixed') return spec.basis
  if (spec.kind === 'flow' && spec.drill !== 'stock') return spec.drill
  return null
}

/**
 * The basis a drill trail that selects ONE series of a flow card must be re-queried on,
 * or `null` when no step in the trail names a series. Checked BEFORE `drillBasis`, because
 * a bar is a narrower claim than the card it sits on. See `seriesDrill` above.
 */
export function seriesDrillBasis(spec: BasisSpec, trail: readonly { key: string; value: string }[]): DateBasis | 'stock' | null {
  return seriesDrillHit(spec, trail)?.basis ?? null
}

/**
 * The whole `seriesDrill` entry the trail landed on, not just its basis — the drill
 * panel's basis line names the bar through the entry's `label`, which is what the
 * registries have been carrying since #1130.
 */
export function seriesDrillHit(spec: BasisSpec, trail: readonly { key: string; value: string }[]): { key: string; value: string; basis: DateBasis | 'stock'; label?: string; asOfNow?: boolean } | null {
  if (spec.kind !== 'flow' || !spec.seriesDrill) return null
  for (const step of trail) {
    const hit = spec.seriesDrill.find((s) => s.key === step.key && s.value === step.value)
    if (hit) return hit
  }
  return null
}

/**
 * The page filter a flow card's own figures are computed WITHOUT, or `undefined`. Its
 * presence is the instruction to `cardCohort`: neutralise that dashboard's status/stage
 * axis before anything in the trail narrows it. See `BasisSpec`'s flow variant.
 */
export function flowIgnores(spec: BasisSpec): string | undefined {
  return spec.kind === 'flow' ? spec.ignores : undefined
}

/**
 * What the DRILL PANEL says about the date it used. NEVER null — the drill states its
 * basis every time, the way the table twin's caption does and the card face does not.
 *
 * The ruling at the top of this file binds the drill as well as the card face: "no card
 * may pick a basis silently" is worth nothing if clicking into one silently re-queries on
 * a different date. The panel prints this under its breadcrumb, and the breadcrumb
 * directly above it already names the bar — so this sentence names the DATE, not the bar.
 *
 * It answers in the same order `cardCohort` decides in, on both dashboards — series,
 * then stock, then the card — which is what keeps the sentence and the query in step.
 * `lib/stats/__tests__/basis.drill-declaration.test.ts` asserts that agreement card by
 * card rather than trusting the two orderings to stay aligned by eye.
 */
export function declareDrillBasis(spec: BasisSpec, trail: readonly { key: string; value: string }[], pageBasis: DateBasis): string {
  const hit = seriesDrillHit(spec, trail)
  const series = hit?.basis ?? null
  // A STOCK SERIES is not the live board. Its bar is a level at a PAST boundary — the
  // pile as it stood at the end of one period — so saying "open as of now" here would be
  // the confident wrong label this whole file exists to prevent: the rows really are a
  // different set from what is open today. The boundary only exists once a period is in
  // the trail; before that the reader is looking at one level per period.
  if (series === 'stock') {
    const ig = stockIgnores(spec)
    const tailStock = ` Every filter applies except the date window${ig ? ` and ${ig}` : ''}, which a level has no use for.`
    // The live pile, not a level: see `asOfNow` on the seriesDrill entry.
    if (hit?.asOfNow) return `These rows are the ${(hit.label ?? 'stock').toLowerCase()} as it stands now, not a period: every filter applies except the date window${ig ? ` and ${ig}` : ''}.`
    return trail.some((d) => d.key === 'bucket')
      ? `These rows are the pile still open at the END of the period you drilled, not the cases that happened in it — so a case resolved since is still here.${tailStock}`
      : `These rows are a level at the end of each period, not a count of what happened in one.${tailStock}`
  }
  if (series === null && isStockSpec(spec)) {
    const ig = stockIgnores(spec)
    return `These rows are what is open as of now, not a period: every filter applies except the date window${ig ? ` and ${ig}` : ''}.`
  }
  const ignored = flowIgnores(spec)
  const tail = ignored ? ` This card is drawn without ${ignored}, so these rows ignore it too.` : ''
  if (series) return `These rows are counted by ${BASIS_NOUN[series]} — the basis of the ${hit?.label ?? 'bar'} you drilled, not the basis selected for the page.${tail}`
  const b = drillBasis(spec)
  // A card that inherits the page still SAYS so. The card face stays clean on the default
  // basis because thirty identical grey lines buy nothing, but a drill panel is one panel
  // opened deliberately, and on a phone the sheet covers the Basis toggle it inherited
  // from — so this is the only place the reader can see which date these rows are on.
  if (!b) return `These rows are counted by ${BASIS_NOUN[pageBasis]}, the basis selected for this page.`
  if (spec.kind === 'flow') return `These rows are counted by ${BASIS_NOUN[b]}, the basis this card is computed from — not the basis selected for the page.${tail}`
  return `These rows are counted by ${BASIS_NOUN[b]}, the basis of the card you drilled — not the basis selected for the page.`
}
