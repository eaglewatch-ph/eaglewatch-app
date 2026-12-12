// lib/uir-stats/basis.ts
// Which date defines the cohort of every card on UIR Statistics. The twin of
// lib/ci-stats/basis.ts -- same contract, same wording, same four kinds; only the card
// ids and the basis vocabulary differ (UIR's page basis is
// incident | submitted | decided, CI's is incident | filed | resolved | emailed).

import type { BasisSpec, DateBasis } from '@/lib/stats/basis'
import type { Basis } from './types'

/**
 * Every ChartCard `id` on the page. Keys must match the `id` props and `CARD_LABEL` in
 * lib/uir-stats/view.ts; the registry is `Record<UirCardId, BasisSpec>`, so a new card
 * with no declared basis does not compile.
 */
export const UIR_CARD_IDS = [
  'period', 'types', 'risk', 'status', 'daily', 'pareto', 'riskmix', 'controllable',
  'where-area', 'where-region', 'sites', 'quadrants', 'repeat', 'compare',
  'calendar', 'hour-dow', 'dow',
  'quality', 'evidence',
  'waterfall', 'pending-over-time', 'backlog-age', 'turnaround', 'rejections', 'targets',
  'by-sa', 'guards', 'dq',
] as const
export type UirCardId = (typeof UIR_CARD_IDS)[number]

/** UIR's page basis is a subset of the shared DateBasis vocabulary. */
export const uirPageBasis = (b: Basis): DateBasis => b

export const UIR_CARD_BASIS: Record<UirCardId, BasisSpec> = {
  // ---- Flow / stock: the backlog cards force basis 'submitted' over unbounded history
  // inside the RPC (the `bl` CTE re-calls uir_stats_base with basis submitted from
  // 2000-01-01), so they have never honoured the page basis. That was true and undeclared;
  // now it is declared.
  waterfall: {
    kind: 'flow',
    series: [
      { label: 'Opening', basis: 'stock' },
      { label: 'Filed', basis: 'submitted' },
      { label: 'Approved', basis: 'decided' },
      { label: 'Rejected', basis: 'decided' },
      { label: 'Closing', basis: 'stock' },
    ],
    // The whole card is computed from the forced submitted-basis set, so that is the
    // cohort a drill off it belongs to. Re-querying it on the page basis is the reported
    // "waterfall decision-drill changes cohort".
    drill: 'submitted',
    // ...but every MOVEMENT bar is a narrower claim than the card, and after the owner
    // ruling of 2026-09-14 all three of them carry a drill. The two decision bars count
    // what was DECIDED in the window, so `drill: 'submitted'` above answered the card and
    // got them wrong by 442 rows on prod. Filed has no value-filter that could express it
    // — the BASIS is the filter — so its row carries a marker step (`bar=filed`) whose
    // only job is to select this entry. `label` is what the drill panel's basis line
    // names, so the reader is told WHICH bar's question the rows answer.
    // Opening and Closing are stocks and stay non-clickable, which is the ruling.
    seriesDrill: [
      { key: 'bar', value: 'filed', basis: 'submitted', label: 'Filed bar' },
      { key: 'status', value: 'approved', basis: 'decided', label: 'Approved bar' },
      { key: 'status', value: 'rejected', basis: 'decided', label: 'Rejected bar' },
    ],
    // 🚨 The card is DRAWN without the status chips and must be DRILLED without them too.
    // Its `bl` CTE re-queries with all four statuses (20260911120000 l.225) — the card's
    // own hint says so out loud — but cardCohort passed `base.status` straight through.
    // Measured on prod 2026-09-14, default 30-day window, all clients:
    //   Filed bar (all statuses)                  3,771
    //   drill with the page chipped to 'pending'    144
    //   drill with the page chipped to 'approved' 3,536
    // Same class as the 3,978-vs-3,536 defect #1130 fixed, and it lands on the very bar
    // this change makes clickable. cardCohort neutralises on the presence of this field.
    ignores: 'the status filter',
  },
  // A level, not a count: pending as it stood at the end of each day, from the same
  // forced submitted-basis unbounded set. A drill off it is a drill into a stock.
  // `ignores` is stated rather than left to the fallback: without it declareBasis' flow
  // branch says "the stage filter", which is CI's vocabulary, on a UIR card.
  'pending-over-time': { kind: 'flow', series: [{ label: 'Pending', basis: 'stock' }], drill: 'stock', ignores: 'the status filter' },
  // Pending right now, aged off created_at -- a stock, not a period.
  'backlog-age': { kind: 'stock', ignores: 'the status filter' },

  // ---- Work: time to a decision is "of the UIRs decided in this window, how long did
  // each take". Its duration math already reads decided_at - created_at whatever the page
  // basis is, so a cohort on any other date mixes the two.
  turnaround: { kind: 'work', basis: 'decided' },

  // ---- Cohort, not perRow -- the opposite of the Critical Incident targets card, and
  // for a real reason. All five rows here (UIRs per guard-day, decided within 24 h, photo
  // rate, Red+Blue agency-notified, pending alert level) read `kpis`, which is one pass
  // over the cohort: "of the UIRs in this window, what share of the decided ones were
  // decided within 24 h". CI's equivalents genuinely read their own resolved and emailed
  // windows after 20260911170000, which is why that card declares per row and this one
  // does not.
  targets: { kind: 'cohort' },

  // ---- The When cards. `dow` and `hour-dow` are PINNED to the incident date, matching
  // the Critical Incident page (20260914110000_uir_stats_when_cards_incident_pinned.sql).
  //
  // They always PLACED rows by the guard's entered incident time but took their
  // MEMBERSHIP from the page basis, so on a non-incident basis they drew a set whose rows
  // can fall outside the window the page describes. Measured on prod over
  // 2026-06-01..08-31: the submitted basis drew 7,636 rows, 27 of which have an incident
  // date outside the range and were therefore placed on days the grid does not draw,
  // while 7,687 incidents actually happened in the window. The RPC now reads them off an
  // incident-basis `inc_w` pass, so these two declarations are true rather than aspirational.
  'hour-dow': { kind: 'fixed', basis: 'incident' },
  dow: { kind: 'fixed', basis: 'incident' },

  // `calendar` stays a COHORT card, and that is not an oversight. Unlike CI's calendar it
  // reads `daily`, which buckets by basis_day -- membership and placement are the SAME
  // date, so it has never had the mixture the other two had. `daily` also feeds the volume
  // trend and the compare column, so pinning it would change three cards to fix none.
  calendar: { kind: 'cohort' },

  // ---- Cohort: the page basis, default incident.
  period: { kind: 'cohort' },
  types: { kind: 'cohort' },
  risk: { kind: 'cohort' },
  status: { kind: 'cohort' },
  daily: { kind: 'cohort' },
  pareto: { kind: 'cohort' },
  riskmix: { kind: 'cohort' },
  controllable: { kind: 'cohort' },
  'where-area': { kind: 'cohort' },
  'where-region': { kind: 'cohort' },
  sites: { kind: 'cohort' },
  quadrants: { kind: 'cohort' },
  repeat: { kind: 'cohort' },
  compare: { kind: 'cohort' },
  quality: { kind: 'cohort' },
  evidence: { kind: 'cohort' },
  rejections: { kind: 'cohort' },
  'by-sa': { kind: 'cohort' },
  guards: { kind: 'cohort' },
  dq: { kind: 'cohort' },
}

export function uirCardBasis(card: string): BasisSpec {
  return UIR_CARD_BASIS[card as UirCardId] ?? { kind: 'cohort' }
}
