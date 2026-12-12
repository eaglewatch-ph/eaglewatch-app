// components/dashboard/TrendSparkline.tsx
// Pure SVG sparkline for KPI tiles. Hidden when fewer than `minPoints`
// non-null points (progressive fill during the first 7 days post-deploy).
//
// `projected` draws an optional dashed continuation (burn-down projection on
// the 201 Overview). Both series share one min/max scale so the dashed line
// can never render outside the box.
import React from 'react'

type Props = {
  points: Array<number | null>
  height?: number
  width?: number
  color?: string                                  // Tailwind text color class
  /** Minimum non-null points before the line renders at all. Default 3. */
  minPoints?: number
  /** Dashed continuation. Index 0 should repeat the last actual value so the
   *  two lines join. Omit or pass [] for no projection. */
  projected?: Array<number | null>
  /** Optional horizontal goal line (the owner-set 201 backlog target). Joins
   *  the shared min/max scale, so the line is always inside the box AND the
   *  series is drawn relative to it — a target far below the whole series
   *  compresses the line toward the top, which is the honest picture. Uses
   *  `referenceColor` rather than `currentColor` so it reads as a separate
   *  object from the trend, not a continuation of it. */
  reference?: number | null
  /** Tailwind text-color class for the reference line. */
  referenceColor?: string
  /**
   * Additional goal lines, each with its own tone and dash pattern.
   *
   * Two lines on one chart is only legible if they are visibly different
   * OBJECTS — the 201 Overview draws a trailing backlog target and a leading
   * expiring-soon target together, and identical strokes would read as one
   * series that jumps. Callers pass distinct `color` + `dash`, and should
   * render a legend beside the chart naming them.
   *
   * They join the same min/max scale as `reference`, so nothing is ever
   * clipped outside the box.
   */
  references?: Array<{ value: number; color: string; dash?: string } | null | undefined>
  /** Opt-in: a null point is a real gap. One polyline per run of non-null points (a lone point is a dot), so no
   *  line is drawn across the gap. Default (off) joins every non-null point in one polyline, as before. Used for
   *  series whose missing days mean "not known yet" (awaiting a roster import). */
  breakAtNulls?: boolean
}

const PADDING = 1

export function TrendSparkline({
  points,
  height = 16,
  width = 60,
  color = 'text-blue-500',
  minPoints = 3,
  projected,
  reference,
  referenceColor = 'text-emerald-600',
  references,
  breakAtNulls = false,
}: Props) {
  const nonNull = points.filter((p): p is number => p != null)
  if (nonNull.length < minPoints) return null

  const proj = (projected ?? []).filter((p): p is number => p != null)
  const hasProjection = proj.length >= 2
  const hasReference = reference != null && Number.isFinite(reference)

  // `reference` is the shorthand for one line; `references` carries any
  // extras. Both end up in the same list so the scale below sees all of them.
  const refLines = [
    ...(hasReference ? [{ value: reference as number, color: referenceColor, dash: '3,2' }] : []),
    ...(references ?? [])
      .filter((r): r is { value: number; color: string; dash?: string } => !!r && Number.isFinite(r.value))
      .map((r) => ({ value: r.value, color: r.color, dash: r.dash ?? '1,3' })),
  ]

  // One scale across every series, including the reference lines — otherwise a
  // target below the series minimum would be clipped outside the box and read
  // as "already met".
  const all = [
    ...nonNull,
    ...(hasProjection ? proj : []),
    ...refLines.map((r) => r.value),
  ]
  const min = Math.min(...all)
  const max = Math.max(...all)
  const range = max - min
  const innerH = height - 2 * PADDING
  const innerW = width - 2 * PADDING
  const totalSlots = points.length + (hasProjection ? proj.length - 1 : 0)
  const step = totalSlots > 1 ? innerW / (totalSlots - 1) : 0

  const yFor = (v: number) =>
    range === 0 ? PADDING + innerH / 2 : PADDING + innerH - ((v - min) / range) * innerH

  const coords: string[] = []
  // Runs of consecutive non-null points (only read when breakAtNulls).
  const runs: string[][] = []
  let run: string[] = []
  for (let i = 0; i < points.length; i++) {
    const v = points[i]
    if (v == null) {
      if (run.length > 0) runs.push(run)
      run = []
      continue
    }
    const c = `${(PADDING + i * step).toFixed(2)},${yFor(v).toFixed(2)}`
    coords.push(c)
    run.push(c)
  }
  if (run.length > 0) runs.push(run)

  const projCoords: string[] = []
  if (hasProjection) {
    for (let i = 0; i < proj.length; i++) {
      const x = PADDING + (points.length - 1 + i) * step
      projCoords.push(`${x.toFixed(2)},${yFor(proj[i]).toFixed(2)}`)
    }
  }

  return (
    <svg
      data-testid="trend-sparkline"
      width={width}
      height={height}
      viewBox={`0 0 ${width} ${height}`}
      className={`${color}`}
      aria-hidden="true"
    >
      {refLines.map((r, i) => (
        <line
          key={`ref-${i}`}
          x1={PADDING}
          x2={width - PADDING}
          y1={yFor(r.value)}
          y2={yFor(r.value)}
          stroke="currentColor"
          strokeWidth={1}
          strokeDasharray={r.dash}
          className={r.color}
        />
      ))}
      {breakAtNulls ? (
        runs.map((r, i) =>
          r.length === 1 ? (
            <circle
              key={`run-${i}`}
              data-testid="trend-sparkline-dot"
              cx={r[0].split(',')[0]}
              cy={r[0].split(',')[1]}
              r={1}
              fill="currentColor"
            />
          ) : (
            <polyline
              key={`run-${i}`}
              data-testid="trend-sparkline-segment"
              fill="none"
              stroke="currentColor"
              strokeWidth={1}
              points={r.join(' ')}
            />
          ),
        )
      ) : (
        <polyline
          fill="none"
          stroke="currentColor"
          strokeWidth={1}
          points={coords.join(' ')}
        />
      )}
      {projCoords.length > 0 && (
        <polyline
          fill="none"
          stroke="currentColor"
          strokeWidth={1}
          strokeDasharray="2,2"
          strokeOpacity={0.55}
          points={projCoords.join(' ')}
        />
      )}
    </svg>
  )
}
