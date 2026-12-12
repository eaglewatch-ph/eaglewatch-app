// app/dashboard/admin/human-resources/experience/SparklineExpandChart.impl.tsx
'use client'
import { useMemo } from 'react'
import {
  Bar, ComposedChart, Legend, Line, XAxis, YAxis, CartesianGrid, ReferenceLine, ResponsiveContainer,
} from 'recharts'
import { ChartContainer, ChartTooltip, ChartTooltipContent } from '@/components/ui/chart'
import { displayStockDelta, type StockDelta } from '@/lib/experience/stock-decomposition'
import { formatSignedYears, formatSparkTick, formatSparkValue, formatTotalYears, monthLabel } from './spark-format'
import type { SparkKind, SparkPoint } from './spark-types'

type MonthTotal = { month: string; totalYears: number | null; delta: StockDelta | null }

const ACCRUAL_COLOR = 'hsl(var(--chart-3))'
const JOINED_COLOR = 'hsl(var(--chart-2))'
const LEFT_COLOR = 'hsl(var(--chart-1))'
const CHANGE_COLOR = 'hsl(var(--muted-foreground))'

/** The bigger, "expand" view of a KPI-tile sparkline — same series, full
 *  recharts axis + tooltip instead of the 100x24 SVG. One generic component
 *  covers every tile: they're all a single value series, differing only in how
 *  that value is formatted (`kind`) and whether zero is a meaningful reference
 *  line (`net` only — the others are magnitudes/percentages that never cross it).
 *
 * `totals` is the lazily-fetched month-end reconstruction (see
 * InteractiveSparkline.tsx for why it isn't a page prop): the running "Total
 * experience", plus how it moved. With `decompose` (the Net change dialog) that
 * movement is drawn as stacked bars — accrual up, joined up, left down — behind
 * the tile's own line, so the reader can SEE that a month can lose experience
 * to churn while the roster's own accrual still carries the total upward.
 *
 * The bars and the line are deliberately different arithmetic and are labelled
 * as such: the line counts hire/exit dates inside the page window, the bars
 * re-partition the total by month-end membership. Only the bars are claimed to
 * add up — and they add up exactly. */
export function SparklineExpandChartImpl({
  points, stroke, kind, height = 280, totals = null, decompose = false,
}: {
  points: SparkPoint[]
  stroke: string
  kind: SparkKind
  height?: number
  totals?: MonthTotal[] | null
  decompose?: boolean
}) {
  const totalsByMonth = useMemo(
    () => new Map((totals ?? []).map(t => [t.month, t])),
    [totals],
  )
  const data = points.map(p => {
    const t = totalsByMonth.get(p.month)
    const d = t?.delta ?? null
    // Rounded for display BEFORE it reaches either the bars or the tooltip, so
    // "= Change in total" equals the three rows above it and the dashed change
    // line equals the top of its own stack. No endpoint totals are on screen
    // in a single tooltip, so the target is the true delta (see
    // displayStockDelta); the reconciliation strip, which does print both
    // ends, passes those instead.
    const shown = d ? displayStockDelta(d) : null
    return {
      month: p.month, label: monthLabel(p.month), value: p.value,
      // Plotted vs reported: `value` positions the line (clipped, so one
      // mass-exit month can't flatten the rest), `readout` is what the
      // tooltip states. Equal for every series but the trend tiles.
      readout: p.actual ?? p.value,
      clipped: p.actual != null && p.actual !== p.value,
      totalYears: t?.totalYears ?? null,
      accrual: shown ? shown.accrualYears : null,
      joined: shown ? shown.joinedYears : null,
      // Negative so recharts stacks it below the zero line, where "service
      // that left" belongs; the tooltip re-renders it with its own sign.
      left: shown ? -shown.leftYears : null,
      change: shown ? shown.changeYears : null,
      counts: d ? { stayed: d.stayedCount, joined: d.joinedCount, left: d.leftCount } : null,
    }
  })
  type PointRow = (typeof data)[number]
  // Gated on real values, not on the prop: a filter whose predecessor readings
  // all failed would otherwise render an empty legend over a bare line.
  const showBars = decompose && data.some(d => d.accrual != null)
  const config = {
    value: { label: 'Value', color: stroke },
    accrual: { label: 'Accrual', color: ACCRUAL_COLOR },
    joined: { label: 'Joined', color: JOINED_COLOR },
    left: { label: 'Left', color: LEFT_COLOR },
    change: { label: 'Change in total', color: CHANGE_COLOR },
  }
  return (
    <ChartContainer config={config} style={{ height }} className="w-full">
      <ResponsiveContainer width="100%" height={height}>
        {/* stackOffset="sign" is REQUIRED, not cosmetic: recharts' default
            ("none") sums a stack's values in order, so the negative "Left"
            bar is subtracted from the running top of the positive stack and
            renders as a band floating ABOVE the zero line — service that left
            drawn as if it were a gain. "sign" stacks positives up from zero
            and negatives down from it, which is the only rendering that
            matches what the numbers say. */}
        <ComposedChart data={data} stackOffset="sign" margin={{ left: 4, right: 12, top: 8, bottom: 4 }}>
          <CartesianGrid vertical={false} />
          <XAxis dataKey="label" tickLine={false} axisLine={false} fontSize={11} interval="preserveStartEnd" />
          <YAxis
            tickLine={false}
            axisLine={false}
            fontSize={11}
            width={56}
            // Stock series (row 1) live far from zero — total experience
            // moves 4,799 -> 5,258 over the window — so recharts' default
            // [0, auto] domain would squash a real 10% climb into a flat line
            // at the top of the chart, and disagree with the tile's own
            // sparkline (sparklineSegments always scales min..max). The flow
            // series keep the zero baseline: they're signed or near-zero
            // magnitudes where "how far above nothing" is the point.
            domain={kind === 'years' || kind === 'count' ? ['auto', 'auto'] : undefined}
            tickFormatter={(v: number) => formatSparkTick(v, kind)}
          />
          {kind === 'net' && <ReferenceLine y={0} stroke="hsl(var(--border))" />}
          <ChartTooltip
            // Trimmed to one payload item because the formatter below renders
            // the WHOLE readout from `item.payload` (which carries every
            // series' value already). Left untrimmed, chart.tsx would call it
            // once per series and stack five copies of the same block.
            content={(props: any) => (
              <ChartTooltipContent
                {...props}
                payload={props.payload?.slice(0, 1)}
                labelFormatter={(_label: unknown, payload: any) => {
                  const p = payload?.[0]?.payload as PointRow | undefined
                  return p ? monthLabel(p.month) : null
                }}
                formatter={(_value: unknown, _name: unknown, item: any) => {
                  const p = item?.payload as PointRow | undefined
                  if (!p || (p.value == null && p.accrual == null)) {
                    return <span className="text-muted-foreground">No data this month</span>
                  }
                  return (
                    <div className="flex w-full flex-col gap-0.5">
                      {p.value != null && (
                        <TipRow label={kind === 'net' ? 'Net from churn' : 'Value'}
                          value={formatSparkValue(p.readout ?? p.value, kind)} />
                      )}
                      {p.clipped && (
                        <span className="text-[10px] text-muted-foreground">
                          Drawn at the axis edge so the other months stay readable.
                        </span>
                      )}
                      {p.accrual != null && p.joined != null && p.left != null && p.change != null && (
                        <>
                          <span className="mt-1 text-[10px] uppercase tracking-wide text-muted-foreground">
                            How the total moved
                          </span>
                          <TipRow label={`Accrual · ${p.counts?.stayed.toLocaleString('en-US')} stayed`}
                            value={formatSignedYears(p.accrual)} color={ACCRUAL_COLOR} />
                          <TipRow label={`Joined · ${p.counts?.joined.toLocaleString('en-US')}`}
                            value={formatSignedYears(p.joined)} color={JOINED_COLOR} />
                          <TipRow label={`Left · ${p.counts?.left.toLocaleString('en-US')}`}
                            value={formatSignedYears(p.left)} color={LEFT_COLOR} />
                          <TipRow label="= Change in total" value={formatSignedYears(p.change)} strong />
                        </>
                      )}
                      {p.totalYears != null && (
                        <TipRow label="Total" value={formatTotalYears(p.totalYears)} strong />
                      )}
                    </div>
                  )
                }}
              />
            )}
          />
          {showBars && (
            <>
              <Bar dataKey="accrual" name="Accrual" stackId="move" fill={ACCRUAL_COLOR} fillOpacity={0.45} isAnimationActive={false} />
              <Bar dataKey="joined" name="Joined" stackId="move" fill={JOINED_COLOR} fillOpacity={0.55} isAnimationActive={false} />
              <Bar dataKey="left" name="Left" stackId="move" fill={LEFT_COLOR} fillOpacity={0.55} isAnimationActive={false} />
              <Line type="monotone" dataKey="change" name="Change in total" stroke={CHANGE_COLOR}
                strokeWidth={1.5} strokeDasharray="4 3" dot={false} activeDot={false} connectNulls={false} />
              <Legend verticalAlign="bottom" height={22} iconType="square" iconSize={8}
                wrapperStyle={{ fontSize: 11 }} />
            </>
          )}
          <Line
            type="monotone"
            dataKey="value"
            name={kind === 'net' ? 'Net from churn' : 'Value'}
            stroke={stroke}
            strokeWidth={2}
            dot={{ r: 3, fill: stroke, strokeWidth: 0 }}
            activeDot={{ r: 4 }}
            connectNulls={false}
          />
        </ComposedChart>
      </ResponsiveContainer>
    </ChartContainer>
  )
}

/** One label/value line of the tooltip readout. */
function TipRow({ label, value, color, strong }: {
  label: string; value: string; color?: string; strong?: boolean
}) {
  return (
    <span className="flex w-full items-center justify-between gap-3">
      <span className="flex items-center gap-1.5 text-muted-foreground">
        {color && <span aria-hidden className="size-2 shrink-0 rounded-[2px]" style={{ background: color }} />}
        {label}
      </span>
      <span className={`font-mono tabular-nums ${strong ? 'font-semibold' : 'font-medium'}`}>{value}</span>
    </span>
  )
}
