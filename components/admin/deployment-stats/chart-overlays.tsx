// components/admin/deployment-stats/chart-overlays.tsx
// The reference marks the Deployment Statistics charts share (design 2026-10-30): a thin line per
// import day, a muted band over buckets no import has covered yet, light shading over the provisional
// last days, and the horizontal threshold lines. Each carries its own text label, so none of it
// relies on colour or hover. Returns FLAT arrays of keyed elements — Recharts introspects a chart's
// direct children (see HealthBarChart.impl.tsx), so no wrapper element.
//
// Every label here is 12px (PR 2, U11: 12px is the floor for text; 11px is for axis ticks only).
import type { ReactElement } from 'react'
import { DefaultZIndexes, ReferenceArea, ReferenceLine, ZIndexLayer } from 'recharts'
import {
  OVERLAY_LABEL_OFFSET_PX, awaitingWordingText, outsideLabelGutterPx, overlayLabelOffset, placeOverlayLabels,
  provisionalWordingText, wrapOverlayLabel, type OverlayLabelPlacement,
} from '@/lib/deployment-stats/chart-view'
import type { ChartThreshold } from '@/lib/deployment-stats/thresholds'

const MUTED = 'hsl(var(--muted-foreground))'

/** Font size (px) of every in-plot label: the app-wide floor for text. */
export const OVERLAY_FONT_PX = 12

/** Plot width the labels are laid out for on a phone: a 390px viewport minus the page and card
 *  padding and the 36px y axis. */
export const PHONE_PLOT_WIDTH_PX = 270
/** …and on a desktop: the narrowest a chart gets there (a half-width card), so a wider plot only
 *  ever has more room than assumed. */
export const DESKTOP_PLOT_WIDTH_PX = 480

/** Width (px) of the y axis, as both charts set it. */
export const CHART_Y_AXIS_WIDTH_PX = 36
/** The margins both charts set, so the plot is the chart's box minus these and the y axis. A chart with a
 *  threshold label outside the plot widens the right one: chartMargin(). */
export const CHART_MARGIN = { left: 4, right: 8, top: 8, bottom: 4 }

/** The margins a chart with these thresholds sets: CHART_MARGIN, with the right margin widened to the
 *  gutter an `outside-right` threshold label needs. Feed `.right` to plotWidthOf / nominalPlotWidthPx, so
 *  the overlay labels are laid out for the plot the chart really has. */
export function chartMargin(thresholds?: ChartThreshold[]): typeof CHART_MARGIN {
  const gutter = outsideLabelGutterPx(
    (thresholds ?? []).filter((t) => t.labelPlacement === 'outside-right').map((t) => t.label),
  )
  return { ...CHART_MARGIN, right: Math.max(CHART_MARGIN.right, gutter) }
}

/** The plot's width when the chart's wrapper is `wrapperWidthPx` wide: the wrapper minus the y axis
 *  and the left and right margins (`rightMarginPx`: the chart's effective one — chartMargin().right).
 *  This is what the labels are laid out for once the wrapper has been measured (a ResizeObserver in
 *  each chart). */
export function plotWidthOf(wrapperWidthPx: number, rightMarginPx: number = CHART_MARGIN.right): number {
  return Math.max(0, wrapperWidthPx - CHART_Y_AXIS_WIDTH_PX - CHART_MARGIN.left - rightMarginPx)
}

/** The plot width `chartOverlays` lays its labels out for BEFORE the wrapper has been measured (server
 *  render, first paint, jsdom). An ESTIMATE: phone widths vary from ~320 to 767px and a desktop chart
 *  from half to the full width of the page. The two nominal widths are deliberately on the narrow side,
 *  which only ever costs a label that would have fitted (its line stays, the tooltip names the import),
 *  never one drawn over another. A wider right margin comes off the plot like it does when measured. */
export function nominalPlotWidthPx(isMobile: boolean, rightMarginPx: number = CHART_MARGIN.right): number {
  const nominal = isMobile ? PHONE_PLOT_WIDTH_PX : DESKTOP_PLOT_WIDTH_PX
  return Math.max(0, nominal - (rightMarginPx - CHART_MARGIN.right))
}

/** The text of one import line, drawn by hand rather than by Recharts' label positions: those push
 *  the text sideways by the same `offset` that pushes it down, so a lower row would drift away from
 *  its line. Here the text always sits OVERLAY_LABEL_OFFSET_PX beside the line (ending at it on the
 *  'left', starting at it on the 'right') and `row` only moves it down. Row 0 is where Recharts'
 *  own 'insideTopRight' label put it. Recharts clones this element with the label's `viewBox`: for
 *  a vertical reference line, x = the line, y = the plot's top. */
function ImportLineLabel({ text, spot, viewBox }: {
  text: string
  spot: OverlayLabelPlacement
  viewBox?: { x?: number; y?: number }
}) {
  if (typeof viewBox?.x !== 'number' || typeof viewBox.y !== 'number') return null
  const x = viewBox.x + (spot.side === 'left' ? -OVERLAY_LABEL_OFFSET_PX : OVERLAY_LABEL_OFFSET_PX)
  const y = viewBox.y + overlayLabelOffset(spot.row)
  // Same layer, class, size and first-line shift ("0.71em" = cap height) as Recharts' own label.
  return (
    <ZIndexLayer zIndex={DefaultZIndexes.label}>
      <text
        x={x}
        y={y}
        className="recharts-text recharts-label"
        textAnchor={spot.side === 'left' ? 'end' : 'start'}
        fontSize={OVERLAY_FONT_PX}
        fill={MUTED}
      >
        <tspan x={x} dy="0.71em">{text}</tspan>
      </text>
    </ZIndexLayer>
  )
}

/** The text of a band or shading, right-aligned OVERLAY_LABEL_OFFSET_PX inside its right edge on `row`
 *  — Recharts' 'insideTopRight' placed by hand for the same reason as ImportLineLabel (its `offset`
 *  also moves the text sideways). Recharts clones this with the area's `viewBox`. */
function RangeLabel({ text, row, viewBox }: {
  text: string
  row: number
  viewBox?: { x?: number; y?: number; width?: number }
}) {
  if (typeof viewBox?.x !== 'number' || typeof viewBox.y !== 'number' || typeof viewBox.width !== 'number') return null
  const x = viewBox.x + viewBox.width - OVERLAY_LABEL_OFFSET_PX
  const y = viewBox.y + overlayLabelOffset(row)
  return (
    <ZIndexLayer zIndex={DefaultZIndexes.label}>
      <text
        x={x}
        y={y}
        className="recharts-text recharts-label"
        textAnchor="end"
        fontSize={OVERLAY_FONT_PX}
        fill={MUTED}
      >
        <tspan x={x} dy="0.71em">{text}</tspan>
      </text>
    </ZIndexLayer>
  )
}

/** The label of a horizontal reference line, drawn OUTSIDE the plot to the right of the line's end
 *  (U13), wrapped to the lines `outsideLabelGutterPx` sized the chart's right margin for and centred
 *  on the line. Recharts clones this with the line's `viewBox`: for a horizontal line, x = the plot's
 *  left, width = the plot's width, y = the line. */
function OutsideRightLabel({ text, viewBox }: {
  text: string
  viewBox?: { x?: number; y?: number; width?: number }
}) {
  if (typeof viewBox?.x !== 'number' || typeof viewBox.y !== 'number' || typeof viewBox.width !== 'number') return null
  const lines = wrapOverlayLabel(text)
  const x = viewBox.x + viewBox.width + OVERLAY_LABEL_OFFSET_PX
  // The block of lines (1.2em apart) is centred on the line: the first baseline sits up by half the
  // block, plus 0.35em to put the middle of the glyphs (not their baseline) on the line.
  const firstDy = 0.35 - ((lines.length - 1) * 1.2) / 2
  return (
    <ZIndexLayer zIndex={DefaultZIndexes.label}>
      <text
        x={x}
        y={viewBox.y}
        className="recharts-text recharts-label"
        textAnchor="start"
        fontSize={OVERLAY_FONT_PX}
        fill={MUTED}
        aria-label={text}
        data-outside-label=""
      >
        {lines.map((line, i) => (
          <tspan key={`${i}-${line}`} x={x} dy={`${i === 0 ? firstDy : 1.2}em`}>{line}</tspan>
        ))}
      </text>
    </ZIndexLayer>
  )
}

/** The horizontal threshold lines (EXITS_WATCH_LEVEL …) as one flat array of keyed elements. A label
 *  is inside the plot at its top left unless the threshold asks for `outside-right` — then the chart
 *  must also use chartMargin(thresholds) so the margin has room for it. */
export function thresholdOverlays(thresholds: ChartThreshold[] | undefined): ReactElement[] {
  return (thresholds ?? []).map((t) => (
    <ReferenceLine
      key={t.label}
      y={t.value}
      stroke={MUTED}
      strokeDasharray="4 3"
      label={
        t.labelPlacement === 'outside-right'
          ? <OutsideRightLabel text={t.label} />
          : { value: t.label, position: 'insideTopLeft', fill: MUTED, fontSize: OVERLAY_FONT_PX }
      }
    />
  ))
}

type Range = { x1: string; x2: string }
/** `short` = the date alone, the label's fallback where the full text has no room. */
type Mark = { x: string; label: string; short?: string }

export function chartOverlays(o: {
  imports: Mark[]
  awaiting: Range[]
  provisional: Range | null
  /** The chart's bucket keys in axis order — where a mark sits along the plot. */
  days: string[]
  /** The plot width: plotWidthOf(measured wrapper, margin.right) once measured, else nominalPlotWidthPx. */
  plotWidthPx: number
}): ReactElement[] {
  const out: ReactElement[] = []
  // Which row each label hangs on, its wording and which side of its line it is drawn (none where it
  // would only run over a neighbour or an import line): placeOverlayLabels.
  const placed = placeOverlayLabels({
    marks: o.imports,
    days: o.days,
    awaiting: o.awaiting,
    provisional: o.provisional,
    plotWidthPx: o.plotWidthPx,
  })

  o.awaiting.forEach((r, i) => {
    const spot = placed.awaiting[i]
    out.push(
      <ReferenceArea
        key={`awaiting-${r.x1}`}
        x1={r.x1}
        x2={r.x2}
        fill={MUTED}
        fillOpacity={0.14}
        label={spot ? <RangeLabel text={awaitingWordingText(spot.text)} row={spot.row} /> : undefined}
      />,
    )
  })

  if (o.provisional) {
    const spot = placed.provisional
    out.push(
      <ReferenceArea
        key="provisional"
        x1={o.provisional.x1}
        x2={o.provisional.x2}
        fill={MUTED}
        fillOpacity={0.07}
        // sits one line lower when the awaiting band's label is in the same corner; shortens or goes
        // (the shading stays, the legend key names it) where it would run through an import line
        label={spot ? <RangeLabel text={provisionalWordingText(spot.text)} row={spot.row} /> : undefined}
      />,
    )
  }

  // Import runs sit days apart; on a long range their labels would collide, so neighbours alternate
  // between two heights, step to the other side of the line near the plot's left edge, fall back to the
  // date alone, and give up their text (the line stays) when there is no room.
  o.imports.forEach((m, i) => {
    const spot = placed.marks[i]
    out.push(
      <ReferenceLine
        key={`import-${m.x}`}
        x={m.x}
        stroke={MUTED}
        strokeWidth={1}
        strokeOpacity={0.8}
        label={
          spot ? <ImportLineLabel text={spot.text === 'short' ? (m.short ?? m.label) : m.label} spot={spot} /> : undefined
        }
      />,
    )
  })

  return out
}
