'use client'
// components/admin/deployment-stats/StatStackedChart.impl.tsx
// Stacked area/bar chart for dim breakdowns (buildStackedSeries output).
// connectNulls is FALSE — an absent bucket is a gap, not zero.
//
// Import estimates (design 2026-10-30): a dim whose bucket carries `${dim}__est`
// is drawn as TWO stacked pieces of one colour — the exact part solid, the
// estimated part lighter and hatched (an SVG pattern, so it is told apart by
// texture and by the legend key, not by colour alone). A chart with no estimate
// draws exactly what it always did.
//
// Diverging bars (the Overview's movements in / out / net): `negativeDims` hang below a
// clearly drawn zero line (each side stacks on its own, so the two never mix signs), and
// `lines` lay a signed series — Net — over them on the same axis, its estimated points
// hollow. Both are opt-in; a chart that passes neither is the bar chart it always was.
//
// A 7-day rolling average (A1): a day-granularity bar chart given `rollingAverage` lays one more line over
// the bars — solid where the window is settled, dashed where it includes days awaiting an import — in the
// composed chart, as DIRECT children of the chart (Recharts reads its children), with its own legend entry
// and tooltip row. Week / month buckets and charts that pass nothing are unchanged.
import { useEffect, useId, useRef, useState } from 'react'
import { useRouter } from 'next/navigation'
import {
  AreaChart, Area, BarChart, Bar, ComposedChart, Line, XAxis, YAxis, CartesianGrid, ReferenceLine, ReferenceArea,
} from 'recharts'
import {
  ChartContainer, ChartTooltip, ChartTooltipContent, ChartLegend, ChartLegendContent,
} from '@/components/ui/chart'
import type { ChartConfig } from '@/components/ui/chart'
import { useIsMobile } from '@/lib/use-is-mobile'
import { estKey, type BucketInfo, type StackedRow } from '@/lib/deployment-stats/chart-data'
import {
  ESTIMATE_BAR_KEY_TEXT, ESTIMATE_BAR_MARKER_KEY_TEXT, ROLLING_AVERAGE_KEY, ROLLING_AVERAGE_LABEL,
  ROLLING_AVERAGE_PROVISIONAL_KEY, awaitingRanges, exactKey, importMarks, isolatedDays, provisionalRange, rollingAverageLineData,
  stackedChartHasEstimate, stackedTooltipModel, withExactParts, withNegatedDims, type RollingAverageSeries,
} from '@/lib/deployment-stats/chart-view'
import type { ChartThreshold } from '@/lib/deployment-stats/thresholds'
import type { Granularity } from '@/lib/deployment-stats/types'
import { seriesColors } from './palette'
import {
  CHART_Y_AXIS_WIDTH_PX, OVERLAY_FONT_PX, chartMargin, chartOverlays, nominalPlotWidthPx, plotWidthOf, thresholdOverlays,
} from './chart-overlays'
import { HatchDefs, LegendWithEstimateKey } from './StatChartLegend'
import { StatChartTooltipContent } from './StatChartTooltip'

type Row = StackedRow

/** A drawn series. `color` (a full hsl(var(--chart-N)) string) overrides the palette slot its index would get. */
type SeriesDef = { key: string; label: string; color?: string }

type Props = {
  rows: Row[]
  /** ≤ 5 — color assigned by index into PALETTE. */
  dims: SeriesDef[]
  kind: 'area' | 'bar'
  /** Bars only. Keys of `dims` drawn BELOW the zero line (a diverging chart). `rows` keep these as
   *  positive counts — the chart negates them only to draw — so tooltips, tables and CSV read "Out 12".
   *  Each side stacks on its own; the y axis then fits both and `yMax` is ignored. */
  negativeDims?: string[]
  /** Bars only. Signed series drawn as a line over the bars on the same axis (e.g. Net). A line's
   *  `${key}__est` (present even at 0) marks its ≈ points with a hollow marker. */
  lines?: SeriesDef[]
  /** Parallel to `rows`: one more tooltip line per bucket (e.g. which era the figures are from). */
  rowNotes?: Array<string | null | undefined>
  height?: number
  reliableFrom?: string | null
  /** ReferenceArea from the first row's day to this day. */
  mutedBefore?: string | null
  mutedLabel?: string
  /** Template containing '{day}' — clicking a point navigates here. */
  dayHref?: string | null
  /** Fixed y-axis top, e.g. so two side-by-side facets of the same metric
   *  share one visual scale instead of each auto-scaling independently
   *  (the small-multiples pitfall — a small facet would otherwise render at
   *  the same height as a large one). Omit to auto-scale as before. */
  yMax?: number
  /** Leave the per-series entries out of the legend because the caller names the series itself (a swatch list beside
   *  the plot). The key for hatched estimates, import lines and the shaded bands stays. */
  hideSeriesLegend?: boolean
  /** Per-bucket coverage parallel to `rows` (stackedBucketInfo, same args): drives
   *  the "Not yet covered by an import" band and the tooltip's "n of N days have
   *  data" / awaiting lines. Omit and the chart shows neither. */
  bucketInfo?: BucketInfo[]
  /** Weekly-import run days (importDaysFromState): a thin "Import 28 Oct" line at
   *  each one inside the axis, and the source of "estimated from the 28 Oct import"
   *  in tooltips. Pass ALL run days, including ones after the range. */
  importDays?: string[]
  /** First day of the provisional shading (light, to the end of the axis) — the
   *  caller derives it from a server-passed date, never the clock. */
  provisionalFrom?: string | null
  /** Bucket size of `rows` — maps importDays / provisionalFrom onto the buckets. Default 'day'. */
  granularity?: Granularity
  /** Horizontal reference lines (e.g. EXITS_WATCH_LEVEL) — drawn like StatEraLineChart's. */
  thresholds?: ChartThreshold[]
  /** Bars at day granularity only. The 7-day average of the stacked total (rollingAverage() in chart-view),
   *  one point per row, matched by day: drawn as a line over the bars. Ignored for week / month buckets,
   *  areas, and a series with no full window. */
  rollingAverage?: RollingAverageSeries
}

/** The average line's colour: the foreground, so it reads against any bar colour. */
const ROLLING_AVERAGE_COLOR = 'hsl(var(--foreground))'

export function StatStackedChart({
  rows, dims, kind, height = 288, reliableFrom, mutedBefore, mutedLabel, dayHref, yMax,
  bucketInfo, importDays, provisionalFrom, granularity = 'day', thresholds, hideSeriesLegend,
  negativeDims, lines, rowNotes, rollingAverage,
}: Props) {
  const router = useRouter()
  // The plot's real width once the chart's box has been measured (clientWidth is 0 until laid out, and
  // always in jsdom); until then the nominal width for the viewport. Same observer idiom as ScrollHintRow.
  const wrapRef = useRef<HTMLDivElement>(null)
  const [wrapWidth, setWrapWidth] = useState(0)
  useEffect(() => {
    const el = wrapRef.current
    if (!el) return
    const update = () => setWrapWidth(el.clientWidth)
    update()
    if (typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(update)
    ro.observe(el)
    return () => ro.disconnect()
  }, [])
  // A threshold label outside the plot widens the right margin; the plot (and so the overlay labels'
  // room) is whatever that margin leaves.
  const margin = chartMargin(thresholds)
  const nominalWidth = nominalPlotWidthPx(useIsMobile(), margin.right)
  const plotWidthPx = wrapWidth > 0 ? plotWidthOf(wrapWidth, margin.right) : nominalWidth
  const uid = useId().replace(/:/g, '')

  // Bars take the first palette slots in order, lines the next ones ("Not split" stays grey, slotless).
  const lineDefs = kind === 'bar' ? (lines ?? []) : []
  const palette = seriesColors([...dims, ...lineDefs].map((d) => d.key))
  const colorFor = (i: number) => dims[i].color ?? palette[i]
  const lineColor = (j: number) => lineDefs[j].color ?? palette[dims.length + j]
  const negative = new Set(kind === 'bar' ? (negativeDims ?? []) : [])
  const diverging = negative.size > 0
  const hasEstimate = stackedChartHasEstimate(rows, dims)
  const lineHasEstimate = lineDefs.some((l) => rows.some((r) => r[estKey(l.key)] != null))
  // The 7-day average: day buckets, bars, and at least one full window.
  const average = kind === 'bar' && granularity === 'day' && rollingAverage?.some((p) => p.value !== null) ? rollingAverage : null
  const averageByDay = new Map((average ?? []).map((p) => [p.day, p]))
  const averageParts = average ? rollingAverageLineData(average) : []
  const averagePartsByDay = new Map((average ?? []).map((p, i) => [p.day, averageParts[i]]))
  const averageHasProvisional = average?.some((p) => p.value !== null && p.provisional) ?? false
  // With estimates, the chart draws exact + estimated pieces from `data`; without,
  // `data` IS `rows` and every series is the single solid piece it always was.
  const split = hasEstimate ? withExactParts(rows, dims) : rows
  // Below-zero dims are drawn negated; everything a reader sees (tooltip, table) comes from `rows`.
  const base = diverging ? withNegatedDims(split, [...negative]) : split
  // …and the two drawn parts of the average line beside the bars' own values.
  const data = average
    ? base.map((r): Row => ({
        ...r,
        [ROLLING_AVERAGE_KEY]: averagePartsByDay.get(r.day)?.settled ?? null,
        [ROLLING_AVERAGE_PROVISIONAL_KEY]: averagePartsByDay.get(r.day)?.provisional ?? null,
      }) as never)
    : base
  // The average's lone readings, per channel: a value with a null on both sides of its own line draws no
  // segment (connectNulls=false), so it gets a dot. Judged on the final `data` columns — a settled point bridged
  // into the dashed channel has a line to ride on there (`bridgedBy`), so it is not lone.
  const averageLoneDays = {
    settled: average ? isolatedDays(data, ROLLING_AVERAGE_KEY, ROLLING_AVERAGE_PROVISIONAL_KEY) : new Set<string>(),
    provisional: average ? isolatedDays(data, ROLLING_AVERAGE_PROVISIONAL_KEY, ROLLING_AVERAGE_KEY) : new Set<string>(),
  }
  const hatchId = (i: number) => `stat-hatch-${uid}-${i}`


  const config: ChartConfig = Object.fromEntries([
    ...lineDefs.map((l, j) => [l.key, { label: l.label, color: lineColor(j) }]),
    ...(average
      ? [
          [ROLLING_AVERAGE_KEY, { label: ROLLING_AVERAGE_LABEL, color: ROLLING_AVERAGE_COLOR }],
          [ROLLING_AVERAGE_PROVISIONAL_KEY, { label: ROLLING_AVERAGE_LABEL, color: ROLLING_AVERAGE_COLOR }],
        ]
      : []),
    ...dims.flatMap((d, i) => [
      [d.key, { label: d.label, color: colorFor(i) }],
      ...(hasEstimate
        ? [
            [exactKey(d.key), { label: d.label, color: colorFor(i) }],
            [estKey(d.key), { label: `${d.label} (estimated)`, color: colorFor(i) }],
          ]
        : []),
    ]),
  ])

  const firstDay = rows[0]?.day
  const lastDay = rows[rows.length - 1]?.day
  const showReliableLine =
    !!reliableFrom && !!firstDay && !!lastDay && reliableFrom >= firstDay && reliableFrom <= lastDay
  const showMutedArea = !!firstDay && !!mutedBefore && mutedBefore > firstDay

  // Recharts v2's onClick state type (MouseHandlerDataParam) isn't exported
  // in a way that's easy to narrow — `any` at this boundary, matching the
  // house pattern for recharts callback params fighting the v2 typing.
  const handleClick = dayHref
    ? (state: any) => {
        const day = state?.activeLabel
        if (day != null) router.push(dayHref.replaceAll('{day}', String(day)))
      }
    : undefined

  const reliableLine = showReliableLine && (
    <ReferenceLine
      x={reliableFrom!}
      stroke="hsl(var(--muted-foreground))"
      strokeDasharray="4 3"
      label={{
        value: 'App data reliable',
        position: 'insideTopRight',
        fill: 'hsl(var(--muted-foreground))',
        fontSize: OVERLAY_FONT_PX,
      }}
    />
  )

  const thresholdLines = thresholdOverlays(thresholds)

  const mutedArea = showMutedArea && (
    <ReferenceArea
      x1={firstDay}
      x2={mutedBefore!}
      fill="hsl(var(--muted-foreground))"
      fillOpacity={0.08}
      label={{
        value: mutedLabel ?? 'Unreliable era',
        position: 'insideTopLeft',
        fontSize: OVERLAY_FONT_PX,
        fill: 'hsl(var(--muted-foreground))',
      }}
    />
  )

  // Import marks, the "not yet covered" band and provisional shading — none of them when
  // the caller passes nothing, so a chart without these props is unchanged.
  const bucketDays = rows.map((r) => r.day)
  const imports = importMarks(importDays, bucketDays, granularity)
  const awaitingBands = awaitingRanges(rows.map((r, i) => ({ day: r.day, awaiting: bucketInfo?.[i]?.awaitingDays ?? 0 })))
  const provisionalBand = provisionalRange(bucketDays, provisionalFrom, granularity)
  const overlays = chartOverlays({
    imports,
    awaiting: awaitingBands,
    provisional: provisionalBand,
    days: bucketDays,
    plotWidthPx,
  })

  // The richer tooltip (≈ values, source import, partial/awaiting lines) only when there
  // is something to add; otherwise the stock one, exactly as before.
  const richTooltip = hasEstimate || !!bucketInfo || lineDefs.length > 0 || !!rowNotes || !!average
  const describe = (day: string) => {
    const idx = rows.findIndex((r) => r.day === day)
    if (idx < 0) return null
    const model = stackedTooltipModel({
      row: rows[idx],
      dims: dims.map((d, k) => ({ key: d.key, label: d.label, color: colorFor(k) })),
      lineDims: lineDefs.map((l, j) => ({ key: l.key, label: l.label, color: lineColor(j) })),
      average: average
        ? { label: ROLLING_AVERAGE_LABEL, color: ROLLING_AVERAGE_COLOR, point: averageByDay.get(day) }
        : undefined,
      info: bucketInfo?.[idx],
      importDays,
      granularity,
    })
    const note = rowNotes?.[idx]
    return note ? { ...model, notes: [...model.notes, note] } : model
  }
  const tooltip = richTooltip
    ? <ChartTooltip content={<StatChartTooltipContent describe={describe} />} />
    : <ChartTooltip content={<ChartTooltipContent indicator="line" />} />
  // One key under the series entries: hatch for the bars, and — when the line over them has ≈ points
  // too — the hollow marker named in the same line.
  const hasEstimateKey = hasEstimate || lineHasEstimate
  const hasImportLine = imports.length > 0
  // A band's label can shorten or drop on a long range, so a drawn band / shading always gets a legend key.
  const hasAwaitingBand = awaitingBands.length > 0
  const hasProvisionalBand = !!provisionalBand
  const legend = hasEstimateKey || hasImportLine || hasAwaitingBand || hasProvisionalBand
    ? (
      <ChartLegend
        content={
          <LegendWithEstimateKey
            keyText={hasEstimateKey ? (lineHasEstimate ? ESTIMATE_BAR_MARKER_KEY_TEXT : ESTIMATE_BAR_KEY_TEXT) : undefined}
            variant="hatch"
            hideSeries={hideSeriesLegend}
            importLineKey={hasImportLine}
            awaitingKey={hasAwaitingBand}
            provisionalKey={hasProvisionalBand}
          />
        }
      />
    )
    : hideSeriesLegend ? null : <ChartLegend content={<ChartLegendContent className="flex-wrap" />} />
  const hatchDefs = hasEstimate && (
    <HatchDefs patterns={dims.map((_, i) => ({ id: hatchId(i), color: colorFor(i) }))} />
  )

  // aspect-auto overrides ChartContainer's default aspect-video: with the
  // wrapper's definite 288px height, aspect-video would impose a 512px
  // intrinsic width that grid tracks treat as min-content — the whole page
  // then scrolls horizontally on phones.
  const containerClass = `aspect-auto h-full w-full ${dayHref ? 'cursor-pointer' : ''}`

  if (kind === 'bar') {
    // Only the outermost piece of a stack is rounded. A diverging chart stacks each side on its own
    // (positive and negative values never share a stack), so each side's last dim is rounded — at its top
    // above the zero line, at its bottom below it.
    const stackOf = (d: SeriesDef) => (diverging ? (negative.has(d.key) ? 'below' : 'above') : 'a')
    const outermost = (d: SeriesDef) => {
      const side = diverging ? dims.filter((o) => negative.has(o.key) === negative.has(d.key)) : dims
      return side[side.length - 1].key === d.key
    }
    const top = (d: SeriesDef): [number, number, number, number] =>
      !outermost(d) ? [0, 0, 0, 0] : negative.has(d.key) ? [0, 0, 3, 3] : [3, 3, 0, 0]
    // A hollow marker on the line's ≈ points; every other point draws nothing (the line carries it).
    const hollowDot = (key: string, color: string) =>
      function HollowDot(props: { cx?: number; cy?: number; payload?: Row }) {
        if (props.cx == null || props.cy == null || props.payload?.[estKey(key)] == null) return null
        return (
          <circle
            data-estimated-point=""
            cx={props.cx}
            cy={props.cy}
            r={4}
            fill="hsl(var(--background))"
            stroke={color}
            strokeWidth={2}
          />
        )
      }
    // A small solid dot on a lone average reading (no segment to carry it), as StatEraLineChart draws one; every
    // other point draws nothing (the line itself carries them).
    const loneDot = (days: Set<string>) =>
      function LoneDot(props: { cx?: number; cy?: number; payload?: Row }) {
        if (props.cx == null || props.cy == null || !props.payload || !days.has(props.payload.day)) return null
        return <circle data-isolated-point="" cx={props.cx} cy={props.cy} r={3.5} fill={ROLLING_AVERAGE_COLOR} />
      }
    // A line over the bars needs the composed chart; bars alone stay the BarChart they always were.
    const Chart = lineDefs.length > 0 || average ? ComposedChart : BarChart
    return (
      <ChartContainer ref={wrapRef} config={config} className={containerClass}>
        <Chart data={data} onClick={handleClick} margin={margin}>
          {hatchDefs}
          <CartesianGrid vertical={false} strokeOpacity={0.4} />
          <XAxis
            dataKey="day"
            tickFormatter={(d: string) => String(d).slice(5)}
            minTickGap={24}
            tickLine={false}
            axisLine={false}
            fontSize={11}
          />
          <YAxis
            width={CHART_Y_AXIS_WIDTH_PX}
            allowDecimals={false}
            domain={
              diverging
                ? [(dataMin: number) => Math.min(0, dataMin), (dataMax: number) => Math.max(0, dataMax)]
                : yMax != null ? [0, yMax] : undefined
            }
            tickLine={false}
            axisLine={false}
            fontSize={11}
          />
          {diverging && (
            <ReferenceLine y={0} stroke="hsl(var(--foreground))" strokeOpacity={0.6} strokeWidth={1.5} />
          )}
          {mutedArea}
          {reliableLine}
          {thresholdLines}
          {overlays}
          {tooltip}
          {legend}
          {hasEstimate
            ? dims.flatMap((d, i) => [
                <Bar
                  key={`${d.key}-exact`}
                  stackId={stackOf(d)}
                  dataKey={exactKey(d.key)}
                  name={d.label}
                  fill={colorFor(i)}
                />,
                <Bar
                  key={`${d.key}-est`}
                  stackId={stackOf(d)}
                  dataKey={estKey(d.key)}
                  name={`${d.label} (estimated)`}
                  fill={`url(#${hatchId(i)})`}
                  stroke={colorFor(i)}
                  strokeWidth={1}
                  radius={top(d)}
                  legendType="none"
                />,
              ])
            : dims.map((d, i) => (
                <Bar
                  key={d.key}
                  stackId={stackOf(d)}
                  dataKey={d.key}
                  fill={colorFor(i)}
                  radius={top(d)}
                />
              ))}
          {lineDefs.map((l, j) => (
            <Line
              key={l.key}
              dataKey={l.key}
              name={l.label}
              stroke={lineColor(j)}
              strokeWidth={2}
              dot={lineHasEstimate ? hollowDot(l.key, lineColor(j)) : false}
              connectNulls={false}
            />
          ))}
          {average && [
            <Line
              key="rolling-average"
              dataKey={ROLLING_AVERAGE_KEY}
              name={ROLLING_AVERAGE_LABEL}
              stroke={ROLLING_AVERAGE_COLOR}
              strokeWidth={2}
              dot={averageLoneDays.settled.size > 0 ? loneDot(averageLoneDays.settled) : false}
              connectNulls={false}
              isAnimationActive={false}
            />,
            ...(averageHasProvisional
              ? [
                  <Line
                    key="rolling-average-provisional"
                    dataKey={ROLLING_AVERAGE_PROVISIONAL_KEY}
                    name={ROLLING_AVERAGE_LABEL}
                    stroke={ROLLING_AVERAGE_COLOR}
                    strokeWidth={2}
                    strokeDasharray="4 3"
                    dot={averageLoneDays.provisional.size > 0 ? loneDot(averageLoneDays.provisional) : false}
                    connectNulls={false}
                    isAnimationActive={false}
                    legendType="none"
                  />,
                ]
              : []),
          ]}
        </Chart>
      </ChartContainer>
    )
  }

  return (
    <ChartContainer ref={wrapRef} config={config} className={containerClass}>
      <AreaChart data={data} onClick={handleClick} margin={margin}>
        {hatchDefs}
        <CartesianGrid vertical={false} strokeOpacity={0.4} />
        <XAxis
          dataKey="day"
          tickFormatter={(d: string) => String(d).slice(5)}
          minTickGap={24}
          tickLine={false}
          axisLine={false}
          fontSize={11}
        />
        <YAxis
          width={CHART_Y_AXIS_WIDTH_PX}
          allowDecimals={false}
          domain={yMax != null ? [0, yMax] : undefined}
          tickLine={false}
          axisLine={false}
          fontSize={11}
        />
        {mutedArea}
        {reliableLine}
        {thresholdLines}
        {overlays}
        {tooltip}
        {legend}
        {hasEstimate
          ? dims.flatMap((d, i) => [
              <Area
                key={`${d.key}-exact`}
                stackId="a"
                type="monotone"
                dataKey={exactKey(d.key)}
                name={d.label}
                fill={colorFor(i)}
                fillOpacity={0.5}
                stroke={colorFor(i)}
                connectNulls={false}
              />,
              <Area
                key={`${d.key}-est`}
                stackId="a"
                type="monotone"
                dataKey={estKey(d.key)}
                name={`${d.label} (estimated)`}
                fill={`url(#${hatchId(i)})`}
                fillOpacity={1}
                stroke={colorFor(i)}
                strokeDasharray="3 2"
                connectNulls={false}
                legendType="none"
              />,
            ])
          : dims.map((d, i) => (
              <Area
                key={d.key}
                stackId="a"
                type="monotone"
                dataKey={d.key}
                fill={colorFor(i)}
                fillOpacity={0.5}
                stroke={colorFor(i)}
                connectNulls={false}
              />
            ))}
      </AreaChart>
    </ChartContainer>
  )
}
