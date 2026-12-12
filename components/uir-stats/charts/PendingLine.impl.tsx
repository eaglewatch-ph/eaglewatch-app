'use client'
// components/uir-stats/charts/PendingLine.impl.tsx — pending at end of each PHT day, with
// the pending_alert target drawn as a reference line.
import { CartesianGrid, Line, LineChart, ReferenceLine, XAxis, YAxis } from 'recharts'
import { ChartContainer, ChartTooltip, ChartTooltipContent, type ChartConfig } from '@/components/ui/chart'

export type PendingPoint = { label: string; pending: number }

type Props = { rows: PendingPoint[]; alert: number | null; height?: number }

const CONFIG: ChartConfig = { pending: { label: 'Pending at end of day', color: '#b45309' } }

export function PendingLine({ rows, alert, height = 240 }: Props) {
  if (rows.length === 0) return <div className="flex items-center justify-center text-sm text-gray-400" style={{ height }}>No data</div>
  // recharts silently drops x-ticks it cannot fit; give it an explicit interval.
  const interval = rows.length <= 45 ? 2 : 'preserveStartEnd'
  return (
    <ChartContainer config={CONFIG} style={{ height }} className="w-full">
      <LineChart data={rows} margin={{ top: 12, right: 8, bottom: 0, left: 0 }}>
        <CartesianGrid vertical={false} strokeDasharray="3 3" />
        <XAxis dataKey="label" tickLine={false} axisLine={false} fontSize={10} interval={interval} />
        <YAxis tickLine={false} axisLine={false} fontSize={10} width={36} allowDecimals={false} />
        <ChartTooltip content={<ChartTooltipContent />} />
        {alert !== null && (
          <ReferenceLine y={alert} stroke="#dc2626" strokeDasharray="4 3"
            label={{ value: `alert ${alert}`, position: 'insideTopRight', fontSize: 10, fill: '#dc2626' }} />
        )}
        <Line type="monotone" dataKey="pending" stroke={CONFIG.pending.color} strokeWidth={2} dot={false} isAnimationActive={false} />
      </LineChart>
    </ChartContainer>
  )
}
