'use client'

import { useMemo } from 'react'
import { formatPhtDateTime } from '@/lib/datetime/pht-datetime'

type HitRow = {
  hour: string
  limit_name: string | null
  hits: number
}

/**
 * Lightweight SVG bar chart of hits-per-hour grouped by limit_name.
 * Zero external deps; renders inline. Good enough for the v1 admin page.
 */
export function RateLimitChart({ hits }: { hits: HitRow[] }) {
  const { hours, byLimit, maxHits } = useMemo(() => {
    const hoursSet = new Set<string>()
    const byLimit = new Map<string, Map<string, number>>()
    let max = 0
    for (const row of hits) {
      hoursSet.add(row.hour)
      const limitName = row.limit_name ?? 'unknown'
      if (!byLimit.has(limitName)) byLimit.set(limitName, new Map())
      const m = byLimit.get(limitName)!
      m.set(row.hour, (m.get(row.hour) ?? 0) + row.hits)
    }
    const sumsPerHour = new Map<string, number>()
    for (const m of byLimit.values()) {
      for (const [hour, hits] of m.entries()) {
        sumsPerHour.set(hour, (sumsPerHour.get(hour) ?? 0) + hits)
      }
    }
    for (const v of sumsPerHour.values()) if (v > max) max = v
    return {
      hours: [...hoursSet].sort(),
      byLimit,
      maxHits: max,
    }
  }, [hits])

  if (hours.length === 0) {
    return (
      <div className="py-8 text-center text-sm text-gray-400">
        No rate-limit hits in the last 7 days.
      </div>
    )
  }

  const colors = ['#3b82f6', '#ef4444', '#10b981', '#f59e0b', '#8b5cf6', '#ec4899', '#6366f1', '#14b8a6']
  const barWidth = 12
  const gap = 2
  const height = 200
  const chartHeight = height - 24

  return (
    <div className="space-y-3">
      <svg
        width="100%"
        viewBox={`0 0 ${hours.length * (barWidth + gap)} ${height}`}
        preserveAspectRatio="none"
        style={{ height }}
      >
        {hours.map((hour, i) => {
          let yOffset = chartHeight
          return [...byLimit.entries()].map(([limitName, hourMap], limitIdx) => {
            const count = hourMap.get(hour) ?? 0
            if (count === 0) return null
            const h = maxHits > 0 ? (count / maxHits) * chartHeight : 0
            yOffset -= h
            return (
              <rect
                key={`${hour}-${limitName}`}
                x={i * (barWidth + gap)}
                y={yOffset}
                width={barWidth}
                height={h}
                fill={colors[limitIdx % colors.length]}
              >
                <title>{`${limitName} @ ${formatPhtDateTime(new Date(hour), 'numeric')}: ${count}`}</title>
              </rect>
            )
          })
        })}
      </svg>
      <div className="flex gap-3 text-xs flex-wrap">
        {[...byLimit.keys()].map((name, i) => (
          <div key={name} className="flex items-center gap-1.5">
            <span
              className="inline-block w-2.5 h-2.5 rounded-sm"
              style={{ background: colors[i % colors.length] }}
            />
            <span className="font-mono">{name}</span>
          </div>
        ))}
      </div>
    </div>
  )
}
