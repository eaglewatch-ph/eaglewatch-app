'use client'
// components/dashboard/charts/HealthBarChart.tsx
// Reusable horizontal bar chart for Tenure Tiers, Attrition Mix, and Hiring Funnel.
// 'use client' required — recharts is client-only.
// Receives plain serializable props (string colorKeys, no functions) — EXCEPT the opt-in
// `barActivate`, which is a callback and therefore usable only from a 'use client' caller.
// See its doc comment.

import { useRouter } from 'next/navigation'
import { useState } from 'react'
import { BarChart, Bar, Cell, Rectangle, Text, XAxis, YAxis, CartesianGrid, ReferenceLine } from 'recharts'
import { useIsMobile } from '@/lib/use-is-mobile'
import {
  ChartContainer,
  ChartTooltip,
  ChartTooltipContent,
  ChartLegend,
  ChartLegendContent,
} from '@/components/ui/chart'
import type { ChartConfig } from '@/components/ui/chart'
import { sharePct, sumSeriesValues } from '@/lib/dashboard/health/share'

export type BarSeries = {
  /** Data key in the row objects */
  dataKey: string
  /** Display label */
  label: string
  /** Full color string, e.g. 'hsl(var(--chart-1))' — bare var(--chart-N) renders BLACK */
  color: string
}

export type HealthBarChartRow = Record<string, string | number>

type Props = {
  rows: HealthBarChartRow[]
  /** The data key for the X axis category label */
  xKey: string
  /** Series definitions for stacked or grouped bars */
  series: BarSeries[]
  /** If true, bars are stacked */
  stacked?: boolean
  /** Optional layout: 'horizontal' (default) or 'vertical' */
  layout?: 'horizontal' | 'vertical'
  height?: number
  /** Category-axis width for the vertical layout (default 72). Long labels
   *  get a middle-ellipsis tick; the tooltip carries the full name. */
  categoryWidth?: number
  /** Per-category fill override keyed by the row's xKey value. Single-series
   *  only (multi-series identity stays with the series color). */
  barColors?: Record<string, string>
  /** Per-category deep-link keyed by the row's xKey value. Plain string map —
   *  serializable across the RSC boundary; navigation happens client-side here. */
  rowHrefs?: Record<string, string>
  /** Optional vertical reference line at a category (horizontal layout only).
   *  On a categorical axis the line snaps to the category's center — the
   *  precise value belongs in the label (e.g. "Median 2.3 yrs"). */
  referenceLine?: { x: string; label: string }
  /** With rowHrefs: restrict clickability to these series dataKeys (e.g. the
   *  "now" series of a then/now comparison). Absent = all series clickable. */
  linkSeriesKeys?: string[]
  /** Single-series only: row key holding a per-category headcount, appended
   *  to the tooltip value line ("55.2 · 41 guards"). Plain data — serializable
   *  across the RSC boundary. */
  tooltipCountKey?: { key: string; noun: string }
  /** Optional second tooltip line holding a PRE-COMPUTED per-row ratio (the
   *  caller divides and rounds — a function prop wouldn't survive the RSC
   *  boundary). Usable WITH tooltipCountKey (Experience: "55.2 · 41 guards"
   *  + "Avg per guard 1.3 yrs") or ALONE, when the bar value is already the
   *  headcount and a second count line would just repeat it (Tenure Tiers,
   *  Hiring Funnel). Rows whose ratio key is absent or non-numeric just get
   *  the value line, unchanged. */
  tooltipRatioKey?: { key: string; label: string; suffix?: string }
  /** MULTI-series only: append each segment's share of its row total to the
   *  segment's tooltip line ("12 · 35%"), and the row total to the tooltip
   *  header ("Jan '26   34 exits"). Computed in-chart by summing `series`
   *  across the row — no upstream data change, and no per-series ratio key
   *  (tooltipRatioKey holds ONE key per row, which can't address 5 stacked
   *  segments). Opt-in: stacked consumers that don't pass it keep the
   *  default tooltip byte-for-byte. */
  tooltipShareOfTotal?: { noun: string }
  /**
   * OPT-IN: turn each drawn bar into a real CONTROL — focusable, activated by click or by
   * Enter/Space, named by `announce` — rather than the pointer-only `rowHrefs` route.
   *
   * Called once per bar with the series' `dataKey`, the row's `xKey` value and the plotted
   * number; return `null` for a bar that is NOT a control and it renders exactly as it does
   * today. Absent (which is every consumer but the CI flow card) leaves `shape` unset, so
   * recharts draws its own Rectangle and nothing about this chart changes.
   *
   * Two reasons it is a callback rather than a plain map like `rowHrefs`: a drill is not a
   * URL on these dashboards (the stats panels hold the trail in state and write the URL
   * shallowly), and the announcement has to carry the bar's own figure, which only the
   * chart knows once recharts has picked the rows apart. The cost is that a caller passing
   * it must be a Client Component — a function prop does not cross the RSC boundary.
   *
   * recharts' own `onClick` is mouse-only, which is why this exists at all: wiring a drill
   * through it would give a pointer a route to rows a keyboard could not reach, re-opening
   * the WCAG 2.1.1 Level A finding `components/stats/row-activation.ts` closed for the
   * drillable table rows.
   */
  barActivate?: (bar: { dataKey: string; category: string; value: number; row: HealthBarChartRow }) => BarActivation | null
}

/**
 * What one activated bar offers.
 *
 * `hit` picks the tap target, and the choice is forced by how the chart is drawn:
 *
 *  · `'column'` (the default) is the bar's whole chart column — recharts' `background`,
 *    full plot height. Right for a GROUPED or single-series chart, where one series owns
 *    one column per band and the columns tile: a 1-CI bar three pixels tall is still
 *    reachable, and nothing else is drawn over it.
 *  · `'mark'` is the bar's own drawn rect. Required for a STACKED chart, where every
 *    segment of a band gets the SAME full-height `background` — three segments would be
 *    three hit areas piled on one another, so the topmost would swallow every click and
 *    the two beneath it would be tab stops that answer someone else's question. The
 *    segments themselves tile vertically, so the mark is the only rect that means "this
 *    series, in this band".
 */
export type BarActivation = { announce: string; onSelect: () => void; hit?: 'column' | 'mark' }

/**
 * Match chart.tsx's DEFAULT tooltip row, which renders numeric values as
 * `item.value.toLocaleString()`. A custom `formatter` replaces that row
 * wholesale (chart.tsx:215), so every branch below must reapply the format or
 * 4-digit values silently lose their separator — the Hiring Funnel's On Duty
 * bar rendered "1643" under a subtitle reading "1,677 guards in pipeline".
 * Numbers only; `lint:tz` permits toLocaleString on a number (it's a timezone
 * hazard only on timestamps), and this chart is `ssr: false` so there is no
 * server/client locale split to hydrate against.
 */
function fmtNum(v: unknown): string {
  return typeof v === 'number' ? v.toLocaleString() : String(v)
}

/** Middle-ellipsis for vertical-layout category ticks that exceed the axis budget. */
function ellipsize(label: string, maxChars: number): string {
  if (label.length <= maxChars) return label
  const keep = Math.max(3, Math.floor((maxChars - 1) / 2))
  return `${label.slice(0, keep)}…${label.slice(-keep)}`
}

/** Axis text size: the design system's 12 px floor. */
const TICK_PX = 12
/** recharts wraps a label by its `style` size, never by `fontSize`, and needs the unit: a bare 12 is ignored (16 px). */
const TICK_STYLE = { fontSize: `${TICK_PX}px` }

/** A label's width in the page font at the tick size (the font recharts wraps by); 0 where there is no canvas. */
function textWidth(text: string): number {
  const ctx = document.createElement('canvas').getContext('2d')
  if (!ctx) return 0
  ctx.font = `${TICK_PX}px ${getComputedStyle(document.body).fontFamily}`
  return ctx.measureText(text).width
}

/**
 * Upright category label for the phone axis that names every bar (`forceAllTicks`). It wraps between words, on up to
 * two lines, to its bar's slot. When any word of any label is wider than a slot, the whole axis steps instead: one
 * line each, every other label one line lower, and shortened with an ellipsis only where it would meet a neighbour in
 * its row or a chart edge.
 */
function SlotTick({ x, y, width = 0, visibleTicksCount = 1, index = 0, payload, fill, labelWidths, widestWord, marginRight }: {
  x?: number | string
  y?: number | string
  width?: number | string
  visibleTicksCount?: number
  index?: number
  payload?: { value?: string | number }
  fill?: string
  labelWidths: number[]
  widestWord: number
  marginRight: number
}) {
  const slot = Number(width) / Math.max(1, visibleTicksCount)
  // 1px spare: recharts measures the same font in the DOM, not on a canvas.
  const stepped = widestWord > slot - 4
  let lineWidth = slot - 3
  if (stepped) {
    // Same-row neighbours are two slots away: a short one leaves this label more room.
    const pair = slot * 2 - 2
    const neighbour = Math.max(labelWidths[index - 2] ?? 0, labelWidths[index + 2] ?? 0)
    const toRightEdge = (visibleTicksCount - index - 0.5) * slot + marginRight
    lineWidth = Math.min(pair * 2 - Math.min(neighbour, pair), Number(x) * 2 - 2, toRightEdge * 2 - 2)
  }
  return (
    <Text
      x={x} y={Number(y) + (stepped && index % 2 === 1 ? TICK_PX + 2 : 0)}
      width={lineWidth} maxLines={stepped ? 1 : 2}
      textAnchor="middle" verticalAnchor="start"
      fontSize={TICK_PX} style={TICK_STYLE} fill={fill}
      className="recharts-cartesian-axis-tick-value"
    >
      {String(payload?.value ?? '')}
    </Text>
  )
}

/**
 * recharts hands a custom `shape` its own rect AND — unconditionally, with no `background`
 * prop needed on the <Bar> — a `background` rect: full plot height, and the bar's OWN width
 * within the category band (Bar.js `background = { x, y: offset.top, width: pos.size,
 * height: offset.height }`). For a grouped chart that is one column per series per band,
 * so the two series' hit areas tile rather than overlap. That column is what a drillable
 * bar offers as its tap target: a 1-CI bar three pixels tall is still reachable.
 *
 * Nullable members, because that is how recharts' own `BarRectangleType` declares them —
 * a non-nullable local type fails `tsc`.
 */
type BarShapeProps = {
  x?: number; y?: number; width?: number; height?: number
  background?: { x?: number | null; y?: number | null; width?: number | null; height?: number | null }
  payload?: HealthBarChartRow
}

/**
 * One bar under `barActivate`. recharts' own Rectangle does the drawing in BOTH branches,
 * so an activated bar and a static one are painted by the same code and `radius` / `fill`
 * / the animation frames behave identically; the only difference is the focusable <g>
 * wrapped around it.
 *
 * The focus ring is DRAWN rather than left to CSS `outline`: outline on an SVG element is
 * still inconsistent across engines, and a focus indicator that renders in only some
 * browsers is not an indicator. Its state is local to the bar, so recharts' tooltip
 * re-renders do not disturb it.
 */
function ActivatableBar({
  shape, xKey, dataKey, resolve,
}: {
  shape: BarShapeProps
  xKey: string
  dataKey: string
  resolve: NonNullable<Props['barActivate']>
}) {
  const [focused, setFocused] = useState(false)
  const { x, y, width, height, background, payload } = shape
  const rect = <Rectangle {...(shape as Record<string, unknown>)} />
  const category = String(payload?.[xKey] ?? '')
  const value = payload?.[dataKey]
  // A zero bar is drawn at zero height — recharts' Rectangle returns null for it outright.
  // Offering it as a control would add an empty tab stop pointing at nothing on screen,
  // which is the inert-control defect the waterfall's stock bars document. The drawer row
  // stays the route to a bar that is not drawn.
  if (!payload || !height || height <= 0 || typeof value !== 'number') return rect
  // The whole ROW, not just the category label: a bucket's LABEL is not its identity —
  // "15 Jul" repeats once a year — so a caller that has to map the clicked mark back to a
  // key needs the raw row it came from, which recharts already hands this shape.
  const act = resolve({ dataKey, category, value, row: payload })
  if (!act) return rect
  // 'mark' deliberately ignores `background`: on a stacked chart every segment of a band
  // is handed the same full-height column, so taking it would pile the segments' hit areas
  // on top of one another. See BarActivation.
  const hit = act.hit === 'mark' ? { x: x ?? 0, y: y ?? 0, width: width ?? 0, height } : {
    x: background?.x ?? x ?? 0,
    y: background?.y ?? y ?? 0,
    width: background?.width ?? width ?? 0,
    height: background?.height ?? height,
  }
  return (
    /* tap-ok: the hit is the bar's chart column, or its own mark when stacked (measured at
       390px over 14 buckets: grouped 8px wide, stacked and single-series 20px). Columns
       tile, so widening one past its slot opens the neighbour's cohort; the drawer rows
       behind "View all" are the equivalent control. Owner ruling 09-14: kept at every width. */
    <g role="button" tabIndex={0} aria-label={act.announce}
      data-bar={`${dataKey}:${category}`}
      onClick={act.onSelect}
      onKeyDown={(e) => {
        if (e.key !== 'Enter' && e.key !== ' ') return
        e.preventDefault()
        act.onSelect()
      }}
      onFocus={() => setFocused(true)}
      onBlur={() => setFocused(false)}
      style={{ cursor: 'pointer', outline: 'none' }}>
      <rect x={hit.x} y={hit.y} width={hit.width} height={hit.height} fill="transparent" />
      {rect}
      {focused && (
        <rect x={(x ?? 0) - 3} y={(y ?? 0) - 3} width={(width ?? 0) + 6} height={height + 6} rx={4}
          fill="none" stroke="#2563eb" strokeWidth={2} />
      )}
    </g>
  )
}

export function HealthBarChart({
  rows,
  xKey,
  series,
  stacked = false,
  layout = 'horizontal',
  height = 160,
  categoryWidth,
  barColors,
  rowHrefs,
  referenceLine,
  linkSeriesKeys,
  tooltipCountKey,
  tooltipRatioKey,
  tooltipShareOfTotal,
  barActivate,
}: Props) {
  const isMobile = useIsMobile()
  // Default vertical geometry (margin 64 + axis 72) is preserved exactly for
  // existing consumers; an explicit categoryWidth moves all label space into
  // the axis so the plot area doesn't shrink twice.
  //
  // …except on a phone, where a caller's desktop-sized `categoryWidth` is a
  // real problem rather than a preference: the Experience leaderboards ask for
  // 150px, and a panel on a 390px screen is ~324px wide, so 46% of the chart
  // was label gutter and the bars themselves had 166px to say anything in.
  // Clamped to 120 below `md`; the ellipsis budget below is derived from
  // `catWidth`, so the ticks shorten to match automatically.
  const catWidth = categoryWidth == null ? 72 : isMobile ? Math.min(categoryWidth, 120) : categoryWidth
  const vertLeftMargin = categoryWidth != null ? 8 : 64
  // Horizontal layout: recharts silently DROPS x-axis ticks it can't fit, so
  // "Experience distribution" rendered five labels for six bars on a phone —
  // the 10+ yrs band had a bar and no name. Forcing `interval={0}` with an
  // angled tick shows every category, but only where that can't itself become
  // a pile-up: a 12-month series has more labels than a phone has room for at
  // any angle, and recharts' auto-skip is the right answer there.
  const forceAllTicks = isMobile && layout === 'horizontal' && rows.length <= 7
  // What SlotTick needs to know about ALL the labels, so every tick reaches the same layout.
  const tickLabels = forceAllTicks ? rows.map(r => String(r[xKey])) : []
  const labelWidths = tickLabels.map(textWidth)
  const widestWord = Math.max(0, ...tickLabels.flatMap(l => l.split(' ')).map(textWidth))
  // A stepped last label sits on one line and may be wider than its slot: give it room to the right.
  const marginRight = Math.min(40, Math.max(8, Math.ceil((labelWidths[labelWidths.length - 1] ?? 0) / 2) - 14))
  const router = useRouter()
  if (rows.length === 0) {
    return (
      <div className="flex items-center justify-center text-sm text-gray-400" style={{ height }}>
        No data
      </div>
    )
  }

  const config: ChartConfig = Object.fromEntries(
    series.map(s => [s.dataKey, { label: s.label, color: s.color }]),
  )

  // Denominator basis for tooltipShareOfTotal — the chart's OWN series, not
  // every numeric key on the row (rows routinely carry extras like a raw
  // month key or a precomputed count that must not inflate the total).
  const seriesKeys = series.map(s => s.dataKey)

  const stackId = stacked ? 'stack' : undefined

  return (
    <ChartContainer config={config} style={{ height }} className="w-full">
      <BarChart
        accessibilityLayer
        data={rows}
        layout={layout}
        margin={{ left: layout === 'vertical' ? vertLeftMargin : 4, right: marginRight, top: 4, bottom: 4 }}
      >
        <CartesianGrid vertical={layout === 'horizontal'} horizontal={layout === 'vertical'} />
        {layout === 'horizontal' ? (
          <>
            <XAxis
              dataKey={xKey} tickLine={false} axisLine={false} tickMargin={4}
              fontSize={TICK_PX}
              // Upright ticks, deliberately NOT angled. An angled
              // `textAnchor="end"` label hangs to the LEFT of its own tick, so
              // the first category runs off the chart ("AWOL (Permanent)"
              // rendered as "WOL (Permanent)") and no fixed left margin fixes
              // it for an arbitrary label. The 36px holds two 12px lines: one label's, or one per stepped row.
              {...(forceAllTicks
                ? { interval: 0 as const, height: 36, tick: (t: object) => <SlotTick {...t} labelWidths={labelWidths} widestWord={widestWord} marginRight={marginRight} /> }
                : {})}
            />
            <YAxis
              tickLine={false}
              axisLine={false}
              width={28}
              fontSize={TICK_PX}
              // 4-digit counts overflow the 28px axis — compact to '3k'
              // (same convention as HealthLineChart).
              tickFormatter={(v: number) => (Math.abs(v) >= 1000 ? `${Math.round(v / 1000)}k` : String(v))}
            />
          </>
        ) : (
          <>
            <XAxis type="number" tickLine={false} axisLine={false} fontSize={TICK_PX} />
            <YAxis
              dataKey={xKey}
              type="category"
              tickLine={false}
              axisLine={false}
              width={catWidth}
              fontSize={TICK_PX}
              tick={{ style: TICK_STYLE }}
              // The default gap (5) drops every other name from a 22px row at
              // 12px (Tenure Distribution: 5 bands in 150px).
              minTickGap={2}
              // Ellipsis only when the caller sized the axis explicitly —
              // default-width consumers keep their exact previous rendering.
              tickFormatter={categoryWidth != null
                ? (v: string) => ellipsize(String(v), Math.floor(catWidth / 7))
                : undefined}
            />
          </>
        )}
        {referenceLine && layout === 'horizontal' && (
          <ReferenceLine
            x={referenceLine.x}
            stroke="hsl(var(--muted-foreground))"
            strokeDasharray="4 3"
            label={{
              value: referenceLine.label,
              // 'top' renders ABOVE the plot edge and gets clipped by the
              // chart's top margin (verified live) — insideTopRight stays
              // within the plot area.
              position: 'insideTopRight',
              fill: 'hsl(var(--muted-foreground))',
              fontSize: TICK_PX,
            }}
          />
        )}
        <ChartTooltip
          content={
            (tooltipCountKey || tooltipRatioKey) && series.length === 1 ? (
              <ChartTooltipContent
                formatter={(value, name, item) => {
                  if (value == null) return null
                  const row = item?.payload as HealthBarChartRow | undefined
                  const n = tooltipCountKey ? row?.[tooltipCountKey.key] : undefined
                  const primary = (
                    <span className="flex w-full items-center justify-between gap-3">
                      <span className="text-muted-foreground">{config[String(name)]?.label ?? String(name)}</span>
                      <span className="font-mono font-medium tabular-nums">
                        {fmtNum(value)}
                        {tooltipCountKey && typeof n === 'number'
                          ? ` · ${fmtNum(n)} ${tooltipCountKey.noun}${n === 1 ? '' : 's'}`
                          : ''}
                      </span>
                    </span>
                  )
                  const ratio = tooltipRatioKey ? row?.[tooltipRatioKey.key] : undefined
                  if (!tooltipRatioKey || typeof ratio !== 'number') return primary
                  return (
                    // The formatter's slot is a `flex w-full flex-wrap` row, so
                    // stacking two lines needs its own full-width column.
                    <div className="flex w-full flex-col gap-0.5">
                      {primary}
                      <span className="flex w-full items-center justify-between gap-3">
                        <span className="text-muted-foreground">{tooltipRatioKey.label}</span>
                        <span className="font-mono font-medium tabular-nums">
                          {fmtNum(ratio)}{tooltipRatioKey.suffix ?? ''}
                        </span>
                      </span>
                    </div>
                  )
                }}
              />
            ) : tooltipShareOfTotal && series.length > 1 ? (
              <ChartTooltipContent
                // Header carries the row total once, so the per-segment lines
                // don't each have to repeat it. Doing it here (rather than
                // appending to the "last" payload item) keeps the total pinned
                // to the top regardless of the order recharts hands us the
                // stacked segments in.
                labelFormatter={(label, payload) => {
                  const row = payload?.[0]?.payload as HealthBarChartRow | undefined
                  const total = sumSeriesValues(row, seriesKeys)
                  return (
                    <span className="flex w-full items-center justify-between gap-3">
                      <span>{String(label)}</span>
                      {total != null && (
                        <span className="font-mono font-normal tabular-nums text-muted-foreground">
                          {fmtNum(total)} {tooltipShareOfTotal.noun}{total === 1 ? '' : 's'}
                        </span>
                      )}
                    </span>
                  )
                }}
                formatter={(value, name, item) => {
                  if (value == null) return null
                  const row = item?.payload as HealthBarChartRow | undefined
                  const total = sumSeriesValues(row, seriesKeys)
                  // Only a positive segment gets a share. A 0 segment would
                  // render "0 · 0%", which is noise, and an all-zero month
                  // would divide by 0 (sharePct returns null, but skipping
                  // early keeps the intent obvious).
                  const share =
                    typeof value === 'number' && value > 0 && total != null
                      ? sharePct(value, total)
                      : null
                  return (
                    <>
                      {/* The formatter replaces the ENTIRE row including the
                          swatch chart.tsx would have drawn. Single-series
                          charts can drop it; a 5-series stacked legend can't —
                          the colour is the only thing tying line to bar. */}
                      <div
                        className="h-2.5 w-2.5 shrink-0 rounded-[2px]"
                        style={{ backgroundColor: item?.color ?? config[String(name)]?.color }}
                      />
                      <span className="flex flex-1 items-center justify-between gap-3 leading-none">
                        <span className="text-muted-foreground">
                          {config[String(name)]?.label ?? String(name)}
                        </span>
                        <span className="font-mono font-medium tabular-nums">
                          {fmtNum(value)}
                          {share != null ? ` · ${share}%` : ''}
                        </span>
                      </span>
                    </>
                  )
                }}
              />
            ) : (
              <ChartTooltipContent />
            )
          }
        />
        {/* flex-wrap: 5-series legends (Attrition Mix) overflow a 390px viewport
            on one line — the shadcn legend row has no wrap by default. */}
        {series.length > 1 && <ChartLegend content={<ChartLegendContent className="flex-wrap" />} />}
        {series.map(s => {
          const linkable = rowHrefs != null && (linkSeriesKeys == null || linkSeriesKeys.includes(s.dataKey))
          return (
            <Bar
              key={s.dataKey}
              dataKey={s.dataKey}
              stackId={stackId}
              fill={s.color}
              radius={stacked ? [0, 0, 0, 0] : [3, 3, 0, 0]}
              cursor={linkable ? 'pointer' : undefined}
              // Near-zero bars stay hittable when they double as links.
              minPointSize={linkable ? 3 : 0}
              onClick={linkable
                ? (d: { payload?: HealthBarChartRow }) => {
                    // rowHrefs is non-null here — narrowed via `linkable` above,
                    // but TS can't see that inside this closure.
                    const href = rowHrefs![String(d?.payload?.[xKey] ?? '')]
                    if (href) router.push(href)
                  }
                : undefined}
              // `shape` stays UNSET unless the caller opted in, so every existing
              // consumer keeps recharts' own rendering path untouched.
              {...(barActivate
                ? { shape: (p: BarShapeProps) => <ActivatableBar shape={p} xKey={xKey} dataKey={s.dataKey} resolve={barActivate} /> }
                : {})}
            >
              {barColors && series.length === 1 &&
                rows.map(r => (
                  <Cell key={String(r[xKey])} fill={barColors[String(r[xKey])] ?? s.color} />
                ))}
            </Bar>
          )
        })}
      </BarChart>
    </ChartContainer>
  )
}
