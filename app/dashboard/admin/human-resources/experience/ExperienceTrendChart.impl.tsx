// app/dashboard/admin/human-resources/experience/ExperienceTrendChart.impl.tsx
'use client'
import {
  ComposedChart, Bar, Cell, Line, XAxis, YAxis, CartesianGrid, ResponsiveContainer,
} from 'recharts'
import { ChartContainer, ChartTooltip, ChartTooltipContent, ChartLegend, ChartLegendContent } from '@/components/ui/chart'
import { monthTick, type ClippedTrend } from '@/lib/experience/trend-clip'
import { fmtYears } from '@/lib/experience/format'
import type { TrendPoint } from '@/lib/experience/types'

export function ExperienceTrendChartImpl({
  rows, clip, height = 240,
}: {
  rows: TrendPoint[]
  /** Precomputed by the wrapper (clipTrendOutliers) — plain data. */
  clip: ClippedTrend
  height?: number
}) {
  if (rows.length === 0) {
    return (
      <div className="flex items-center justify-center text-sm text-muted-foreground" style={{ height }}>
        No hires or exits recorded in the last 12 months
      </div>
    )
  }
  const clippedKeys = new Set(clip.clipped.map(c => `${c.month}:${c.field}`))
  // Lost plotted as negative so bars point down; actual* fields feed the tooltip.
  const data = clip.rows.map((r, i) => ({
    month: r.month,
    label: monthTick(r.month),
    gained: r.gained,
    lost: -r.lost,
    net: r.net,
    actualGained: rows[i].gained,
    actualLost: rows[i].lost,
    actualNet: rows[i].net,
  }))
  // Colors: gained=green (chart-2), lost=red (chart-1) — both from the repo's
  // categorical ramp. Net uses the ink/foreground token, not chart-4 (gold) —
  // dataviz validator flagged chart-4 at 1.68:1 contrast against a white
  // surface (needs >=3:1), too faint for a 2px line; foreground reads as the
  // neutral "net total" line convention and passes contrast easily.
  const config = {
    gained: { label: 'Gained', color: 'hsl(var(--chart-2))' },
    lost: { label: 'Lost', color: 'hsl(var(--chart-1))' },
    net: { label: 'Net', color: 'hsl(var(--foreground))' },
  }
  return (
    <ChartContainer config={config} style={{ height }} className="w-full">
      <ResponsiveContainer width="100%" height={height}>
        <ComposedChart accessibilityLayer data={data} margin={{ left: 4, right: 8, top: 8, bottom: 4 }}>
          <CartesianGrid vertical={false} />
          <XAxis dataKey="label" tickLine={false} axisLine={false} fontSize={12} interval="preserveStartEnd" />
          <YAxis
            tickLine={false}
            axisLine={false}
            fontSize={12}
            width={40}
            domain={clip.cap != null ? [-clip.cap, clip.cap] : undefined}
            allowDataOverflow={clip.cap != null}
          />
          <ChartTooltip
            content={
              <ChartTooltipContent
                formatter={(_value, name, item) => {
                  const p = item?.payload as (typeof data)[number] | undefined
                  if (!p) return null
                  const actual =
                    name === 'gained' ? p.actualGained : name === 'lost' ? p.actualLost : p.actualNet
                  // No "+0.0"/"−0.0" — same rule as the KPI tiles' signedYears.
                  const sign = Math.abs(actual) < 0.05 ? ''
                    : name === 'gained' ? '+' : name === 'lost' ? '−' : actual >= 0 ? '+' : '−'
                  const label = name === 'gained' ? 'Gained' : name === 'lost' ? 'Lost' : 'Net'
                  return (
                    <span className="flex w-full items-center justify-between gap-3">
                      <span className="text-muted-foreground">{label}</span>
                      <span className="font-mono font-medium tabular-nums">
                        {sign}{fmtYears(Math.abs(actual))} yrs
                      </span>
                    </span>
                  )
                }}
              />
            }
          />
          <ChartLegend content={<ChartLegendContent />} />
          <Bar dataKey="gained" fill="hsl(var(--chart-2))" radius={[2, 2, 0, 0]}>
            {data.map(d => (
              <Cell key={d.month} fillOpacity={clippedKeys.has(`${d.month}:gained`) ? 0.45 : 1} />
            ))}
          </Bar>
          <Bar dataKey="lost" fill="hsl(var(--chart-1))" radius={[0, 0, 2, 2]}>
            {data.map(d => (
              <Cell key={d.month} fillOpacity={clippedKeys.has(`${d.month}:lost`) ? 0.45 : 1} />
            ))}
          </Bar>
          <Line type="monotone" dataKey="net" stroke="hsl(var(--foreground))" strokeWidth={2} dot={false} />
        </ComposedChart>
      </ResponsiveContainer>
    </ChartContainer>
  )
}
