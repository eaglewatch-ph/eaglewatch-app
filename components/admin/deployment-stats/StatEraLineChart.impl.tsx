'use client'
// components/admin/deployment-stats/StatEraLineChart.impl.tsx
// Era-aware line chart: each series draws up to four Lines (sheet / app-ramp
// / app / manual) sharing one color, so a metric's provenance is visible on
// the chart itself rather than only in the CoverageChip. connectNulls is
// FALSE everywhere — an absent day is a real gap, not zero (see chart-data.ts).
//
// Import estimates (design 2026-10-30): a point whose value includes a weekly-import
// estimate gets a HOLLOW marker (exact points stay unmarked, as before) and the
// legend gains one "Hollow marker = estimated" key. A chart with no estimate draws
// exactly what it always did.
//
// Isolated points: a value whose previous and next day are both empty has no segment to ride on, so a plain line
// would paint nothing for it (e.g. Guard balance read on 30 Oct and 1 Nov only). Such a point gets a small solid
// dot in the line's colour; a connected run is unchanged, and an isolated ESTIMATED point keeps its hollow marker.
import { useEffect, useRef, useState } from 'react'
import { useRouter } from 'next/navigation'
import { LineChart, Line, XAxis, YAxis, CartesianGrid, ReferenceLine } from 'recharts'
import {
  ChartContainer, ChartTooltip, ChartTooltipContent, ChartLegend, ChartLegendContent,
} from '@/components/ui/chart'
import type { ChartConfig } from '@/components/ui/chart'
import { useIsMobile } from '@/lib/use-is-mobile'
import type { EraKey, EraPoint } from '@/lib/deployment-stats/chart-data'
import {
  ESTIMATE_MARKER_KEY_TEXT, awaitingRanges, eraAxisInfo, eraChartHasEstimate, eraRowIsEstimated,
  eraTooltipModel, importMarks, isolatedDays, mergeEraRows, niceDomain, provisionalRange, type EraRow,
} from '@/lib/deployment-stats/chart-view'
import { ERA_KEYS } from '@/lib/deployment-stats/chart-data'
import type { ChartThreshold } from '@/lib/deployment-stats/thresholds'
import type { Granularity } from '@/lib/deployment-stats/types'
import {
  CHART_Y_AXIS_WIDTH_PX, OVERLAY_FONT_PX, chartMargin, chartOverlays, nominalPlotWidthPx, plotWidthOf, thresholdOverlays,
} from './chart-overlays'
import { LegendWithEstimateKey } from './StatChartLegend'
import { StatChartTooltipContent } from './StatChartTooltip'

export type EraLineSeries = {
  key: string
  label: string
  /** Full hsl(var(--chart-N)) string — a PALETTE entry. */
  color: string
  points: EraPoint[]
}

type Props = {
  series: EraLineSeries[]
  height?: number
  reliableFrom?: string | null
  thresholds?: ChartThreshold[]
  /** Template containing '{day}' — clicking a point navigates here. */
  dayHref?: string | null
  allowDecimals?: boolean
  /** 'zero' (default): the y axis starts at 0, as it always did. 'fit': a rounded domain around the data
   *  (and the thresholds) so a stock that moves within a narrow band is not drawn flat; the axis minimum is
   *  its first tick, so it is labelled (U7). */
  yDomain?: 'zero' | 'fit'
  /** Weekly-import run days (importDaysFromState): a thin "Import 28 Oct"
   *  line at each one inside the axis, and the source named in "≈x estimated from the
   *  28 Oct import" tooltips. Pass ALL run days, including ones after the range. */
  importDays?: string[]
  /** First day of the provisional shading (light, to the end of the axis) — the caller
   *  derives it from a server-passed date, never the clock. */
  provisionalFrom?: string | null
  /** Bucket size of the series' points — maps importDays / provisionalFrom onto buckets.
   *  Default 'day'. The "not yet covered by an import" band needs nothing: it is read from
   *  each point's `awaitingDays` (markAwaiting / SeriesOpts.importState). */
  granularity?: Granularity
}

type Row = EraRow

/** Tooltip order = the order the Lines are drawn. */
const ERA_ORDER: EraKey[] = ['sheet', 'ramp', 'manual', 'app']

/** True when at least one row has a non-null value for `dataKey` — skipping
 *  eras with nothing to plot keeps the tooltip from listing empty lines. */
function hasAnyValue(rows: Row[], dataKey: string): boolean {
  return rows.some((r) => r[dataKey] !== null && r[dataKey] !== undefined)
}

export function StatEraLineChart({
  series, height = 288, reliableFrom, thresholds, dayHref, allowDecimals, yDomain = 'zero',
  importDays, provisionalFrom, granularity = 'day',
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
  // One row per day of the union of the series' days (mergeEraRows): `${key}_${era}`
  // values, plus `${key}_${era}__est` where a point carries an import estimate.
  const rows = mergeEraRows(series)
  const hasEstimate = eraChartHasEstimate(series)
  // 'fit': a rounded domain over every plotted value and every threshold line; nothing plotted keeps the auto axis.
  const fitted = (() => {
    if (yDomain !== 'fit') return null
    const values = [
      ...series.flatMap((s) => s.points.flatMap((p) => ERA_KEYS.map((era) => p[era]))),
      ...(thresholds ?? []).map((t) => t.value),
    ].filter((v): v is number => typeof v === 'number' && Number.isFinite(v))
    if (values.length === 0) return null
    return niceDomain(Math.min(...values), Math.max(...values), { integer: !(allowDecimals ?? false) })
  })()

  const config: ChartConfig = {}
  for (const s of series) {
    config[`${s.key}_app`] = { label: s.label, color: s.color }
    config[`${s.key}_ramp`] = { label: `${s.label} (app ramp — unreliable)`, color: s.color }
    config[`${s.key}_sheet`] = { label: `${s.label} (sheet era)`, color: 'hsl(var(--muted-foreground))' }
    config[`${s.key}_manual`] = { label: `${s.label} (manual)`, color: s.color }
  }

  const firstDay = rows[0]?.day
  const lastDay = rows[rows.length - 1]?.day
  const showReliableLine =
    !!reliableFrom && !!firstDay && !!lastDay && reliableFrom >= firstDay && reliableFrom <= lastDay

  const bucketDays = rows.map((r) => r.day)
  const axisInfo = eraAxisInfo(series, bucketDays)
  const imports = importMarks(importDays, bucketDays, granularity)
  const awaitingBands = awaitingRanges(axisInfo.map((a) => ({ day: a.day, awaiting: a.awaitingDays })))
  const provisionalBand = provisionalRange(bucketDays, provisionalFrom, granularity)
  const overlays = chartOverlays({
    imports,
    awaiting: awaitingBands,
    provisional: provisionalBand,
    days: bucketDays,
    plotWidthPx,
  })

  // The richer tooltip (≈ values, source import, partial/awaiting lines) only when there is
  // something to add; otherwise the stock one, exactly as before.
  const richTooltip =
    hasEstimate || series.some((s) => s.points.some((p) => p.awaitingDays || p.totalDays))
  const pointsByDay = series.map((s) => new Map(s.points.map((p) => [p.day, p])))
  const describe = (day: string) =>
    eraTooltipModel({
      day,
      importDays,
      granularity,
      lines: series.flatMap((s, i) =>
        ERA_ORDER.flatMap((era) => {
          const point = pointsByDay[i].get(day)
          return point && point[era] !== null
            ? [{ key: `${s.key}_${era}`, label: String(config[`${s.key}_${era}`].label), color: s.color, era, point }]
            : []
        }),
      ),
    })
  const tooltip = richTooltip
    ? <ChartTooltip content={<StatChartTooltipContent describe={describe} />} />
    : <ChartTooltip content={<ChartTooltipContent indicator="line" />} />
  const hasImportLine = imports.length > 0
  // A band's label can shorten or drop on a long range, so a drawn band / shading always gets a legend key.
  const hasAwaitingBand = awaitingBands.length > 0
  const hasProvisionalBand = !!provisionalBand
  const legend = hasEstimate || hasImportLine || hasAwaitingBand || hasProvisionalBand
    ? (
      <ChartLegend
        content={
          <LegendWithEstimateKey
            keyText={hasEstimate ? ESTIMATE_MARKER_KEY_TEXT : undefined}
            variant="hollow"
            importLineKey={hasImportLine}
            awaitingKey={hasAwaitingBand}
            provisionalKey={hasProvisionalBand}
          />
        }
      />
    )
    : <ChartLegend content={<ChartLegendContent className="flex-wrap" />} />

  // A hollow marker on the points whose value includes an import estimate, a small solid dot on a lone reading
  // (no segment to carry it); every other point draws nothing (the line itself carries them, as before).
  const markerDot = (seriesKey: string, era: EraKey, color: string, isolated: Set<string>, opacity: number) =>
    function MarkerDot(props: { cx?: number; cy?: number; payload?: Row }) {
      if (props.cx == null || props.cy == null) return null
      if (eraRowIsEstimated(props.payload, seriesKey, era)) {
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
      if (!props.payload || !isolated.has(props.payload.day)) return null
      return (
        <circle data-isolated-point="" cx={props.cx} cy={props.cy} r={3.5} fill={color} fillOpacity={opacity} />
      )
    }
  // Neither an estimate nor a lone reading in the channel: `dot={false}`, exactly as before.
  const dotFor = (seriesKey: string, era: EraKey, color: string, opacity = 1) => {
    const isolated = isolatedDays(rows, `${seriesKey}_${era}`)
    return hasEstimate || isolated.size > 0 ? markerDot(seriesKey, era, color, isolated, opacity) : false
  }

  // Recharts v2's onClick state type (MouseHandlerDataParam) isn't exported
  // in a way that's easy to narrow — `any` at this boundary, matching the
  // house pattern for recharts callback params fighting the v2 typing.
  const handleClick = dayHref
    ? (state: any) => {
        const day = state?.activeLabel
        if (day != null) router.push(dayHref.replaceAll('{day}', String(day)))
      }
    : undefined

  return (
    <ChartContainer
      ref={wrapRef}
      config={config}
      className={`aspect-auto h-full w-full ${dayHref ? 'cursor-pointer' : ''}`}
    >
      <LineChart data={rows} onClick={handleClick} margin={margin}>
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
          allowDecimals={allowDecimals ?? false}
          domain={fitted ? [fitted.min, fitted.max] : undefined}
          ticks={fitted?.ticks}
          tickLine={false}
          axisLine={false}
          fontSize={11}
        />
        {showReliableLine && (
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
        )}
        {thresholdOverlays(thresholds)}
        {overlays}
        {tooltip}
        {legend}
        {series.flatMap((s) => {
          // Recharts introspects LineChart's direct children to configure axes
          // and the legend — a wrapper element (<g>/<Fragment>) hides the Lines
          // from that traversal, so this builds one FLAT array of Line elements
          // instead (same convention as HealthBarChart.impl.tsx's series.map).
          const sheetHas = hasAnyValue(rows, `${s.key}_sheet`)
          const rampHas = hasAnyValue(rows, `${s.key}_ramp`)
          const manualHas = hasAnyValue(rows, `${s.key}_manual`)
          const appHas = hasAnyValue(rows, `${s.key}_app`)

          // `_app` normally carries the series' legend entry. But a range can
          // have NO app-era data at all for a series (e.g. a custom Feb–Mar
          // window, entirely before reliableFrom) — the other three Lines are
          // all hardcoded legendType="none", so the series would render with
          // real, visible lines and zero legend entries. When `_app` is empty,
          // promote exactly ONE of the remaining visible eras to the default
          // legendType, by priority manual > sheet > ramp (manual is the most
          // "real" of the three non-app eras; ramp is explicitly unreliable so
          // it's the last resort).
          let legendCarrier: 'manual' | 'sheet' | 'ramp' | null = null
          if (!appHas) {
            if (manualHas) legendCarrier = 'manual'
            else if (sheetHas) legendCarrier = 'sheet'
            else if (rampHas) legendCarrier = 'ramp'
          }

          const lines = []
          if (sheetHas) {
            lines.push(
              <Line
                key={`${s.key}_sheet`}
                dataKey={`${s.key}_sheet`}
                stroke="hsl(var(--muted-foreground))"
                strokeDasharray="4 3"
                strokeWidth={2}
                dot={dotFor(s.key, 'sheet', 'hsl(var(--muted-foreground))')}
                connectNulls={false}
                legendType={legendCarrier === 'sheet' ? undefined : 'none'}
              />,
            )
          }
          if (rampHas) {
            lines.push(
              <Line
                key={`${s.key}_ramp`}
                dataKey={`${s.key}_ramp`}
                stroke={s.color}
                strokeOpacity={0.35}
                strokeWidth={2}
                dot={dotFor(s.key, 'ramp', s.color, 0.35)}
                connectNulls={false}
                legendType={legendCarrier === 'ramp' ? undefined : 'none'}
              />,
            )
          }
          if (manualHas) {
            lines.push(
              <Line
                key={`${s.key}_manual`}
                dataKey={`${s.key}_manual`}
                stroke={s.color}
                strokeDasharray="2 2"
                strokeWidth={2}
                dot={dotFor(s.key, 'manual', s.color)}
                connectNulls={false}
                legendType={legendCarrier === 'manual' ? undefined : 'none'}
              />,
            )
          }
          if (appHas) {
            lines.push(
              <Line
                key={`${s.key}_app`}
                dataKey={`${s.key}_app`}
                stroke={s.color}
                strokeWidth={2}
                dot={dotFor(s.key, 'app', s.color)}
                connectNulls={false}
              />,
            )
          }
          return lines
        })}
      </LineChart>
    </ChartContainer>
  )
}
