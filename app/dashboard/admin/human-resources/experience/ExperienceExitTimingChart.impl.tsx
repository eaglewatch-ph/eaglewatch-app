// app/dashboard/admin/human-resources/experience/ExperienceExitTimingChart.impl.tsx
'use client'
import Link from 'next/link'
import { LineChart, Line, XAxis, YAxis, CartesianGrid, ResponsiveContainer } from 'recharts'
import { ChartContainer, ChartTooltip, ChartTooltipContent } from '@/components/ui/chart'
import { monthTick } from '@/lib/experience/trend-clip'
import type { ExitTimingPoint } from '@/lib/experience/types'

const BACKFILL_EXITS_HREF = '/dashboard/admin/human-resources/experience/backfill?kind=undated_exit'

/** `backfillLink={false}` renders the undated-exit footnote without its
 *  backfill-worklist link — for hosts whose viewer may lack the
 *  human-resources section (the detachment profile's deployment-OR-hr
 *  audience), where the link would just 302 to /dashboard. Default true:
 *  the Experience page itself is always HR-gated. */
export function ExperienceExitTimingChart({ rows, height = 240, backfillLink = true }: { rows: ExitTimingPoint[]; height?: number; backfillLink?: boolean }) {
  if (rows.length === 0 || rows.every(r => r.medianTenureYears === null)) {
    return <div className="flex items-center justify-center text-sm text-muted-foreground" style={{ height }}>No exits in the last 12 months</div>
  }
  const data = rows.map(r => ({
    label: monthTick(r.month),
    median: r.medianTenureYears === null ? null : Number(r.medianTenureYears.toFixed(1)),
    exits: r.count,
    unknown: r.unknownCount,
    backouts: r.backoutCount,
  }))
  // Exits with no recorded stint start are excluded from the median (see
  // exitTimingSeries) — surface how many, or a heavy-backfill month reads as
  // a clean number when half its exits were withheld. Back-outs are excluded
  // too, permanently: they never started, so they have no tenure to measure
  // (their ~8-day paperwork spans once understated this median by 26%).
  const totalUnknown = rows.reduce((s, r) => s + r.unknownCount, 0)
  const totalBackouts = rows.reduce((s, r) => s + r.backoutCount, 0)
  // Neutral ink line (matches the trend chart's net line rationale: chart-4
  // gold fails the dataviz contrast check for thin lines).
  const config = { median: { label: 'Median tenure at exit (yrs)', color: 'hsl(var(--foreground))' } }
  return (
    <div>
    <ChartContainer config={config} style={{ height }} className="w-full">
      <ResponsiveContainer width="100%" height={height}>
        <LineChart accessibilityLayer data={data} margin={{ left: 4, right: 8, top: 8, bottom: 4 }}>
          <CartesianGrid vertical={false} />
          <XAxis dataKey="label" tickLine={false} axisLine={false} fontSize={12} interval="preserveStartEnd" />
          <YAxis tickLine={false} axisLine={false} fontSize={12} width={40} />
          <ChartTooltip
            content={
              <ChartTooltipContent
                formatter={(value, _name, item) => {
                  // Zero-exit months carry median=null (rendered as a line
                  // gap); ChartTooltipContent only guards undefined, so null
                  // would fall through as a dangling " yrs".
                  if (value == null) return null
                  const p = item?.payload as (typeof data)[number] | undefined
                  // A median of 1–2 exits is noise, not a trend — say how many
                  // exits are behind each point so it isn't over-read. Withheld
                  // slices are named per kind (undated = fixable, back-outs =
                  // permanently out of the median).
                  const withheld = p
                    ? [
                        p.unknown > 0 ? `${p.unknown} undated` : null,
                        p.backouts > 0 ? `${p.backouts} back-out${p.backouts === 1 ? '' : 's'}` : null,
                      ].filter(Boolean).join(', ')
                    : ''
                  return (
                    <span className="flex w-full items-center justify-between gap-3">
                      <span className="text-muted-foreground">Median tenure</span>
                      <span className="font-mono font-medium tabular-nums">
                        {value} yrs{p ? ` · ${p.exits} exit${p.exits === 1 ? '' : 's'}` : ''}
                        {withheld ? ` (${withheld})` : ''}
                      </span>
                    </span>
                  )
                }}
              />
            }
          />
          <Line
            type="monotone"
            dataKey="median"
            stroke="hsl(var(--foreground))"
            strokeWidth={2}
            dot={{ r: 3 }}
            activeDot={{ r: 5 }}
            connectNulls={false}
          />
        </LineChart>
      </ResponsiveContainer>
    </ChartContainer>
    {(totalUnknown > 0 || totalBackouts > 0) && (
      <p className="mt-1.5 text-xs leading-snug text-muted-foreground">
        {totalUnknown > 0 && (
          <>
            {totalUnknown} exit{totalUnknown === 1 ? '' : 's'} in this window have no recorded stint
            start date — counted in exit totals but excluded from the median.
            {backfillLink && (
              <>
                {' '}
                {/* tap-ok: inline prose link mid-sentence — 44px would break the paragraph */}
                <Link href={BACKFILL_EXITS_HREF} className="text-link hover:underline">
                  Date them from the 201 file
                </Link>{' '}
                to bring them into it.
              </>
            )}
          </>
        )}
        {totalBackouts > 0 && (
          <>
            {totalUnknown > 0 ? ' ' : ''}
            {totalBackouts} back-out{totalBackouts === 1 ? '' : 's'} counted in exit totals but not
            the median — a back-out never started, so there is no tenure to measure.
          </>
        )}
      </p>
    )}
    </div>
  )
}
