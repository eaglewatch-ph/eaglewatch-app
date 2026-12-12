// lib/experience/sparkline.ts
// Pure SVG polyline math for the KPI-tile sparklines. Server-renderable —
// no recharts, no client JS.

/**
 * Map a value series onto `points` for an SVG <polyline> in a w×h viewBox.
 * First value at x=0, last at x=w; series min at y=h, max at y=0 (SVG y is
 * inverted). A flat series renders as the horizontal midline. Fewer than 2
 * points -> '' (nothing to draw).
 */
export function sparklinePoints(values: number[], w: number, h: number): string {
  if (values.length < 2) return ''
  const min = Math.min(...values)
  const max = Math.max(...values)
  const span = max - min
  const step = w / (values.length - 1)
  const r1 = (n: number) => Math.round(n * 10) / 10
  return values
    .map((v, i) => {
      const y = span === 0 ? h / 2 : h - ((v - min) / span) * h
      return `${r1(i * step)},${r1(y)}`
    })
    .join(' ')
}

/**
 * Null-aware sibling of the above, for a series where a month can legitimately
 * have NO value (e.g. early-attrition % in a month with no dated exit).
 *
 * A null must not be drawn as 0 — on a percentage series that reads as "nobody
 * left early", the exact false-good the undated-exit handling exists to
 * prevent. Instead the line BREAKS: each contiguous run of real values becomes
 * its own polyline, and a run of one becomes a dot (a 1-point polyline renders
 * nothing). X positions still come from the full-length index, so the months
 * stay in place either side of a gap; the y scale spans the non-null values.
 * All-null (or all-but-one) input yields no segments and one or zero dots.
 */
export function sparklineSegments(
  values: (number | null)[], w: number, h: number,
): { segments: string[]; dots: { x: number; y: number }[] } {
  const known = values.filter((v): v is number => v != null)
  if (known.length === 0 || values.length < 2) return { segments: [], dots: [] }
  const min = Math.min(...known)
  const max = Math.max(...known)
  const span = max - min
  const step = w / (values.length - 1)
  const r1 = (n: number) => Math.round(n * 10) / 10

  const segments: string[] = []
  const dots: { x: number; y: number }[] = []
  let run: { x: number; y: number }[] = []
  const flush = () => {
    if (run.length >= 2) segments.push(run.map(p => `${p.x},${p.y}`).join(' '))
    else if (run.length === 1) dots.push(run[0])
    run = []
  }
  values.forEach((v, i) => {
    if (v == null) { flush(); return }
    const y = span === 0 ? h / 2 : h - ((v - min) / span) * h
    run.push({ x: r1(i * step), y: r1(y) })
  })
  flush()
  return { segments, dots }
}
