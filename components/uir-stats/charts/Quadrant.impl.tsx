'use client'
// components/uir-stats/charts/Quadrant.impl.tsx — one dot per site: x = UIRs per guard-day,
// y = Red+Blue share %, size = guards. Dashed lines at the medians. Click a dot to drill.
import { CartesianGrid, ReferenceLine, Scatter, ScatterChart, XAxis, YAxis, ZAxis } from 'recharts'
import { ChartContainer, ChartTooltip, type ChartConfig } from '@/components/ui/chart'
import type { QuadrantPoint } from '@/lib/uir-stats/where-when'

type Props = { points: QuadrantPoint[]; mx: number | null; my: number | null; height?: number; onPick?: (p: QuadrantPoint) => void }
const CONFIG: ChartConfig = { sites: { label: 'Sites', color: '#2563eb' } }

function Tip({ active, payload }: { active?: boolean; payload?: { payload: QuadrantPoint }[] }) {
  if (!active || !payload?.length) return null
  const p = payload[0].payload
  return (
    <div className="rounded-md border bg-white px-2.5 py-1.5 text-xs shadow-sm">
      <div className="font-semibold">{p.site}</div>
      <div>{p.x.toFixed(2)} per guard-day · {p.y.toFixed(1)}% Red+Blue</div>
      <div className="text-gray-500">{p.n.toLocaleString('en-PH')} UIRs · {p.r} guards</div>
    </div>
  )
}

export function Quadrant({ points, mx, my, height = 280, onPick }: Props) {
  if (points.length === 0) return <div className="flex items-center justify-center text-sm text-gray-400" style={{ height }}>Not enough sites with guard-days to plot</div>
  return (
    <ChartContainer config={CONFIG} style={{ height }} className="w-full">
      <ScatterChart margin={{ top: 12, right: 12, bottom: 4, left: 0 }}>
        <CartesianGrid strokeDasharray="3 3" />
        <XAxis type="number" dataKey="x" name="UIRs per guard-day" tickLine={false} axisLine={false} fontSize={10} label={{ value: 'UIRs per guard-day', position: 'insideBottomRight', fontSize: 10, dy: 10 }} />
        <YAxis type="number" dataKey="y" name="Red+Blue %" unit="%" tickLine={false} axisLine={false} fontSize={10} width={40} />
        <ZAxis type="number" dataKey="r" range={[40, 400]} name="Guards" />
        {mx !== null && <ReferenceLine x={mx} stroke="#6b7280" strokeDasharray="4 3" label={{ value: `median ${mx.toFixed(2)}`, position: 'insideTopLeft', fontSize: 10, fill: '#6b7280' }} />}
        {my !== null && <ReferenceLine y={my} stroke="#6b7280" strokeDasharray="4 3" label={{ value: `median ${my.toFixed(0)}%`, position: 'insideRight', fontSize: 10, fill: '#6b7280' }} />}
        <ChartTooltip cursor={{ strokeDasharray: '3 3' }} content={<Tip />} />
        <Scatter data={points} fill="#2563eb" fillOpacity={0.55} stroke="#1d4ed8" isAnimationActive={false}
          cursor={onPick ? 'pointer' : undefined} onClick={onPick ? (d: { payload?: QuadrantPoint }) => d?.payload && onPick(d.payload) : undefined} />
      </ScatterChart>
    </ChartContainer>
  )
}
