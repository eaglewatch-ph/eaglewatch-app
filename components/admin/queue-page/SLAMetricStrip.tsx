// components/admin/queue-page/SLAMetricStrip.tsx
//
// Tone-tinted metric cards rendered as a responsive grid. Consumers
// compute their own values + tones server-side and pass them in via
// QueuePageConfig.metricConfig.

import type { ReactNode } from 'react'
import { ArrowDownRight, ArrowUpRight, Minus } from 'lucide-react'
import { METRIC_TONES, type MetricTone } from './tokens'

/** Optional trend delta shown beneath a metric value. `dir` drives the caret +
 *  color; `invert` flips the good/bad colouring for "lower is better" metrics
 *  (e.g. overdue rising is bad → an `up` delta renders red). */
export type MetricDelta = {
  /** Pre-formatted magnitude, e.g. '+5.0 pts' or '−3'. */
  text: string
  dir: 'up' | 'down' | 'flat'
  invert?: boolean
  /** Small caption, e.g. 'vs 4 wks ago'. */
  caption?: string
}

export type MetricCardSpec = {
  label: string
  value: string | number
  /** The figure could not be read: show "—" with a screen-reader "couldn't load", never the value. */
  unavailable?: boolean
  tone: MetricTone
  hint?: string
  /** Optional leading glyph (e.g. a Lucide icon element) shown beside the label. */
  icon?: ReactNode
  delta?: MetricDelta
}

type Props = {
  metrics: MetricCardSpec[]
}

function deltaColor(d: MetricDelta): string {
  if (d.dir === 'flat') return 'text-gray-400'
  const good = d.invert ? d.dir === 'down' : d.dir === 'up'
  return good ? 'text-emerald-600' : 'text-red-600'
}

function DeltaChip({ d }: { d: MetricDelta }) {
  const Icon = d.dir === 'up' ? ArrowUpRight : d.dir === 'down' ? ArrowDownRight : Minus
  return (
    <div className={`mt-0.5 flex items-center gap-1 text-xs font-semibold ${deltaColor(d)}`}>
      <Icon className="h-3.5 w-3.5" aria-hidden />
      <span className="tabular-nums">{d.text}</span>
      {d.caption && <span className="font-normal text-gray-400">{d.caption}</span>}
    </div>
  )
}

export default function SLAMetricStrip({ metrics }: Props) {
  if (!metrics.length) return null
  return (
    <div className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-4 gap-3 mb-4">
      {metrics.map((m) => (
        <div key={m.label} className={`rounded-lg border px-4 py-3 ${METRIC_TONES[m.tone]}`}>
          <div className="flex items-center gap-1.5 text-xs uppercase text-gray-500 tracking-wide">
            {m.icon}
            <span>{m.label}</span>
          </div>
          <div className="text-2xl font-bold text-gray-900 tabular-nums">
            {m.unavailable ? (
              <>
                <span aria-hidden>—</span>
                <span className="sr-only">couldn't load</span>
              </>
            ) : m.value}
          </div>
          {m.hint && <div className="text-xs text-gray-500 mt-0.5">{m.hint}</div>}
          {m.delta && !m.unavailable && <DeltaChip d={m.delta} />}
        </div>
      ))}
    </div>
  )
}
