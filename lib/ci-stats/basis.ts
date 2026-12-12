// lib/ci-stats/basis.ts
// Which date defines the cohort of every card on Critical Incident Statistics.
// The rule, the wording and the four kinds live in lib/stats/basis.ts; this file is only
// the per-card assignment, and it is the ONE place that assignment is made -- a card that
// wants a different basis changes its entry here, and the SQL, the drill, the CSV and the
// three declarations follow.

import type { BasisSpec, DateBasis } from '@/lib/stats/basis'
import type { Basis } from './types'

/**
 * Every ChartCard `id` on the page, in page order. The registry below is
 * `Record<CiCardId, BasisSpec>`, so adding a card without declaring its basis does not
 * compile -- which is the mechanical half of "no card may pick a basis silently".
 */
export const CI_CARD_IDS = [
  'insights',
  // Right now -- all three read ci_stats_now, which has no date window at all.
  'board', 'owners', 'ages',
  'period',
  'types', 'crit', 'risk', 'pareto', 'crit_period',
  'agency', 'guard', 'quadrant', 'ctrl_type',
  'cctv', 'cctv_out', 'cctv_type', 'cctv_period',
  'ttr', 'flow', 'bands', 'delivery', 'lag', 'targets',
  'area', 'region', 'sites', 'repeat',
  'calendar', 'hours', 'dow',
  'gauges', 'filing', 'evidence',
  'by_sa', 'calibration', 'by_resolver', 'effort',
  'dq', 'exports', 'report',
] as const
export type CiCardId = (typeof CI_CARD_IDS)[number]

/** The CI page basis is a subset of the shared DateBasis vocabulary. */
export const ciPageBasis = (b: Basis): DateBasis => b

export const CI_CARD_BASIS: Record<CiCardId, BasisSpec> = {
  // ---- Stock: no date window. ci_stats_now forces 2000-01-01..2100-12-31, basis filed
  // and stage open+resolved, and honours every other filter. `ignores` names the stage
  // filter because that one is not obvious from "date filters do not apply".
  board: { kind: 'stock', ignores: 'the stage filter' },
  owners: { kind: 'stock', ignores: 'the stage filter' },
  ages: { kind: 'stock', ignores: 'the stage filter' },

  // ---- Work: pinned to an action date whatever the toggle says.
  // Time to resolve and resolution-by-band are "of the cases resolved in this window, how
  // long did they take" -- on the incident basis they would silently answer a different
  // question (of the cases that HAPPENED here, how long did the resolved ones take),
  // which is the half of the P1 the flow bars made visible.
  ttr: { kind: 'work', basis: 'resolved' },
  bands: { kind: 'work', basis: 'resolved' },
  by_resolver: { kind: 'work', basis: 'resolved' },
  // Delivery is about reports that WENT OUT in the window.
  delivery: { kind: 'work', basis: 'emailed' },
  // The lag card is two things at once and always was: a median over the reports emailed
  // in the window, and a live list of resolved cases still waiting for their email. The
  // second is a stock (ci_stats' `delivery.awaiting` now reads the stock set), so the card
  // declares both rather than letting the list borrow the median's basis.
  lag: {
    kind: 'flow',
    series: [
      { label: 'Resolved to emailed', basis: 'emailed' },
      { label: 'Awaiting email', basis: 'stock' },
    ],
    drill: 'emailed',
    // Both series declared for the same reason the flow card declares all three: with
    // only the awaiting one marked, two of the card's readings would carry a marker and
    // one would not, and the reason for the asymmetry would live nowhere.
    //
    // `awaiting` is why this exists. The L5 insight ("N resolved, report not sent")
    // counts the AWAITING stock and used to open this card with no bar named, so the
    // drill took `drill: 'emailed'` — a cohort whose only allowed stage is `emailed`,
    // i.e. reports that HAVE been sent. The incidents the insight named could not appear
    // in the drill it opened. On `stock` + `asOfNow` the cohort is the live
    // resolved-not-yet-emailed pile, which is the set the number came from.
    seriesDrill: [
      { key: 'bar', value: 'lag', basis: 'emailed', label: 'Resolved to emailed' },
      { key: 'bar', value: 'awaiting', basis: 'stock', asOfNow: true, label: 'Awaiting email' },
    ],
  },

  // ---- Flow: three series, three different definitions. This is the P1 card.
  flow: {
    kind: 'flow',
    series: [
      { label: 'New', basis: 'filed' },
      { label: 'Resolved', basis: 'resolved' },
      { label: 'Open at end', basis: 'stock' },
    ],
    // A drill off the flow card with no bar named lands on its INFLOW: the panel lists
    // the periods and the rows behind a period are the cases filed in it.
    drill: 'filed',
    // ...and a drill that DOES name a bar is re-queried on that bar's own date. All three
    // are declared, `new` included: leaving it to `drill` above would have worked, but
    // then two of the card's rows would carry a marker and one would not, and the reason
    // for the asymmetry would live nowhere. `stock` is the odd one — it is not a window
    // at all, and viewParams turns its bucket step into an `open_as_of` boundary rather
    // than a narrowing. See lib/ci-stats/view.ts.
    seriesDrill: [
      { key: 'bar', value: 'new', basis: 'filed', label: 'New' },
      { key: 'bar', value: 'resolved', basis: 'resolved', label: 'Resolved' },
      { key: 'bar', value: 'open', basis: 'stock', label: 'Open at end' },
    ],
  },

  // ---- Per-row: the targets card mixes cohort and action measures by design.
  targets: { kind: 'perRow' },

  // ---- Fixed to the incident date: the When cards. A calendar that took its MEMBERSHIP
  // from the page basis but its PLACEMENT from the incident date drew an August incident
  // nowhere on a September grid and disagreed with its own table twin (class C). Pinning
  // both to the incident date is the only shape where the card and its grid agree.
  calendar: { kind: 'fixed', basis: 'incident' },
  hours: { kind: 'fixed', basis: 'incident' },
  dow: { kind: 'fixed', basis: 'incident' },

  // ---- Cohort: the page basis, default incident. Everything else.
  insights: { kind: 'cohort' },
  period: { kind: 'cohort' },
  types: { kind: 'cohort' },
  crit: { kind: 'cohort' },
  risk: { kind: 'cohort' },
  pareto: { kind: 'cohort' },
  crit_period: { kind: 'cohort' },
  agency: { kind: 'cohort' },
  guard: { kind: 'cohort' },
  quadrant: { kind: 'cohort' },
  ctrl_type: { kind: 'cohort' },
  cctv: { kind: 'cohort' },
  // Deliberately cohort, not stock: "of the incidents in this window, these CCTV requests
  // are still outstanding". A stock reading would need its own unbounded query.
  cctv_out: { kind: 'cohort' },
  cctv_type: { kind: 'cohort' },
  cctv_period: { kind: 'cohort' },
  area: { kind: 'cohort' },
  region: { kind: 'cohort' },
  sites: { kind: 'cohort' },
  repeat: { kind: 'cohort' },
  // Filing lag and the quality gauges are properties OF the incidents in the cohort --
  // how complete the report for each was, and how long after the incident it arrived --
  // not a throughput measure over reports filed in the window. Keeping them on the cohort
  // is also what makes the client report's "filed within 24 h" agree with its own
  // incident count.
  gauges: { kind: 'cohort' },
  filing: { kind: 'cohort' },
  evidence: { kind: 'cohort' },
  by_sa: { kind: 'cohort' },
  calibration: { kind: 'cohort' },
  effort: { kind: 'cohort' },
  dq: { kind: 'cohort' },
  exports: { kind: 'cohort' },
  report: { kind: 'cohort' },
}

/** `CARD_LABEL` in view.ts and the drill panel both key on plain strings. */
export function ciCardBasis(card: string): BasisSpec {
  return CI_CARD_BASIS[card as CiCardId] ?? { kind: 'cohort' }
}

/**
 * The per-row bases of the targets card, in the order TargetsCard renders them. Its
 * `perRow` declaration is only honest if the rows actually say which date each is on.
 */
export const CI_TARGET_ROW_BASIS = {
  resolved_within: 'resolved',
  emailed_within: 'emailed',
  // 'cohort', NOT a hardcoded 'incident'. These four are properties of the incidents in
  // the cohort, and `ci_stats` builds that cohort on the PAGE basis — so switching the
  // page to filed / resolved / emailed changes the population they are measured over.
  // Naming 'incident' anyway made the row label, the twin's Basis column and the
  // accessible summary all state a date the number was not counted on, which is the one
  // thing a `perRow` declaration exists to prevent.
  filed_within_24h: 'cohort',
  photo_rate: 'cohort',
  cctv_form: 'cohort',
  time_spent: 'cohort',
} as const satisfies Record<string, DateBasis | 'cohort'>

/** Resolve one targets row's declared basis against the basis the page is on. */
export function ciTargetRowBasis(row: (typeof CI_TARGET_ROW_BASIS)[keyof typeof CI_TARGET_ROW_BASIS], pageBasis: DateBasis): DateBasis {
  return row === 'cohort' ? pageBasis : row
}
