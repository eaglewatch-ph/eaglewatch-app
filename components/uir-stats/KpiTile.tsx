import { Card, CardContent } from '@/components/ui/card'
import { cn } from '@/lib/utils'
import type { Delta } from '@/lib/uir-stats/format'

type Props = {
  label: string
  value: string
  unit?: string
  sub?: string
  delta?: Delta | null
  tone?: 'default' | 'warn' | 'ok' | 'bad' | 'rev'
  /** Small series for the sparkline, oldest first. */
  spark?: number[]
}

const TONE: Record<NonNullable<Props['tone']>, string> = {
  default: 'text-gray-900', warn: 'text-amber-700', ok: 'text-emerald-700', bad: 'text-rose-700', rev: 'text-violet-700',
}
const DELTA: Record<Delta['tone'], string> = { good: 'text-emerald-700', bad: 'text-rose-700', flat: 'text-gray-500' }

function Spark({ s }: { s: number[] }) {
  if (s.length < 2) return null
  const W = 100, H = 22, max = Math.max(...s), min = Math.min(...s)
  const pts = s.map((v, i) => `${(i * (W / (s.length - 1))).toFixed(1)},${(H - 3 - ((v - min) / ((max - min) || 1)) * (H - 6)).toFixed(1)}`)
  const [lx, ly] = pts[pts.length - 1].split(',')
  return (
    <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" className="mt-1.5 h-[22px] w-full" aria-hidden="true">
      <polyline points={pts.join(' ')} fill="none" stroke="currentColor" strokeWidth="1.5" className="text-blue-600" />
      <circle cx={lx} cy={ly} r="2" className="fill-blue-600" />
    </svg>
  )
}

export function KpiTile({ label, value, unit, sub, delta, tone = 'default', spark }: Props) {
  return (
    <Card className={cn('min-w-0', tone === 'warn' && 'border-amber-600')} data-testid={`kpi-${label}`}>
      <CardContent className="p-3">
        <div className="text-[11px] font-semibold uppercase tracking-wide text-gray-500">{label}</div>
        <div className={cn('mt-1 text-[26px] font-semibold leading-tight tabular-nums', TONE[tone])} data-testid={`kpi-${label}-value`}>
          {value}{unit && <span className="ml-1 text-[13px] font-medium text-gray-500">{unit}</span>}
        </div>
        {(delta || sub) && (
          <div className="mt-1.5 text-xs text-gray-500">
            {delta && <span className={cn('font-semibold', DELTA[delta.tone])}>{delta.text}</span>}
            {delta && sub && ' · '}
            {sub}
          </div>
        )}
        {spark && <Spark s={spark} />}
      </CardContent>
    </Card>
  )
}
