// app/dashboard/admin/human-resources/experience/spark-types.ts
// Shared shape for the KPI-tile sparklines (Net/Gained/Lost/Early/Boomerang)
// once they carry per-month labels — see InteractiveSparkline.tsx.

/** One month's value for a KPI sparkline. `value: null` means "no data that
 *  month" (e.g. boomerang rate before an exit cohort matures) — rendered as
 *  a break in the line, never a false zero.
 *
 *  `actual` is set only where `value` has been altered to keep the line
 *  drawable — today that means the trend tiles, whose series is passed through
 *  `clipTrendOutliers` so one mass-exit month can't flatten the other eleven
 *  (lib/experience/trend-clip.ts). Every READOUT prefers it, so the tile plots
 *  the clipped shape but reports the true figure — the same "draw clipped,
 *  report raw" split ExperienceTrendChart.impl.tsx already uses for the big
 *  chart's bars, and what keeps a hovered month agreeing with the `?type=trend`
 *  CSV offered in the same dialog. Undefined everywhere else, where the two are
 *  the same number. */
export type SparkPoint = { month: string; value: number | null; actual?: number | null }

/** Formatting discriminant for the hover tooltip + expand-dialog readout.
 *  Mirrors the exact display convention each KPI tile already uses (see
 *  `fmt`/`signedYears` in ExperienceKpis.tsx) so a hovered point and the
 *  tile's headline number never disagree. */
export type SparkKind =
  | 'net' | 'gainedYears' | 'lostYears' | 'percent0' | 'percent1'
  // Stock tiles (row 1). `years` is an unsigned magnitude — Total experience,
  // Average/Median per guard and Experience at risk all read "N.N yrs", so
  // one kind covers the four; `count` is the plain head-count on "Guards
  // counted".
  | 'years' | 'count'
