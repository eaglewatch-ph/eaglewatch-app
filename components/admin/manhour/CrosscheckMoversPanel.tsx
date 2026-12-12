'use client'
import Link from 'next/link'
import { TrendSparkline } from '@/components/dashboard/TrendSparkline'
import type { Mover, Metric } from '@/lib/manhour/crosscheck-trend'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'

export function CrosscheckMoversPanel({
  improved, regressed, metric, hrefFor,
}: {
  improved: Mover[]
  regressed: Mover[]
  metric: Metric
  /** Optional drill-down link per mover key (null = plain text). */
  hrefFor?: (groupKey: string) => string | null
}) {
  const fmt = (n: number) => (metric === 'rate' ? `${n.toFixed(1)}/100` : String(n))
  return (
    <div className="grid gap-4 sm:grid-cols-2">
      <MoverList title="Most improved" tone="emerald" movers={improved} fmt={fmt} sign="−" hrefFor={hrefFor} />
      <MoverList title="Most regressed" tone="rose" movers={regressed} fmt={fmt} sign="+" hrefFor={hrefFor} />
    </div>
  )
}

function MoverList({
  title, tone, movers, fmt, sign, hrefFor,
}: {
  title: string
  tone: 'emerald' | 'rose'
  movers: Mover[]
  fmt: (n: number) => string
  sign: string
  hrefFor?: (groupKey: string) => string | null
}) {
  const ring = tone === 'emerald' ? 'ring-emerald-200' : 'ring-rose-200'
  const text = tone === 'emerald' ? 'text-emerald-700' : 'text-rose-700'
  const spark = tone === 'emerald' ? 'text-emerald-500' : 'text-rose-500'
  return (
    <div className={`rounded-lg border border-gray-200 bg-white p-3 ring-1 ${ring}`}>
      <h3 className={`text-xs font-semibold uppercase tracking-wide ${text}`}>{title}</h3>
      {movers.length === 0 ? (
        <p className="mt-2 text-sm text-gray-500">No movement vs the previous period.</p>
      ) : (
        <ul className="mt-2 space-y-1.5">
          {movers.map((m) => {
            const href = hrefFor?.(m.groupKey) ?? null
            return (
            <li key={m.groupKey} className="flex items-center justify-between gap-2">
              {href
                ? <Link href={href} className={cn('inline-flex min-w-0 items-center text-sm text-indigo-700 hover:underline', TAP_MD)}><span className="truncate">{m.label}</span></Link>
                : <span className="min-w-0 truncate text-sm text-gray-800">{m.label}</span>}
              <span className="flex items-center gap-2">
                <TrendSparkline points={m.sparkline} color={spark} />
                <span className={`tabular-nums text-xs font-medium ${text}`}>
                  {sign}{fmt(Math.abs(m.delta))}
                </span>
                <span className="tabular-nums text-[11px] text-gray-400">
                  {fmt(m.prev)}→{fmt(m.latest)}
                </span>
              </span>
            </li>
            )
          })}
        </ul>
      )}
    </div>
  )
}
