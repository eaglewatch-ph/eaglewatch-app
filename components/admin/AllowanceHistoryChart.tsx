'use client'

import { useEffect, useState } from 'react'
import { fetchAllowanceHistory } from '@/lib/allowance/history-actions'
import type { HistoryPoint } from '@/lib/allowance/history'
import { formatAllowance } from '@/lib/allowance/format'
import { Alert, AlertTitle, AlertDescription } from '@/components/ui/alert'
import { isNextRedirect } from '@/lib/offline/queue-handlers'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { actionFailureText, loadFailedText } from '@/lib/ui/failure-text'

interface Props {
  detachmentId: string
  employeeId: string
}

const W = 320
const H = 100
const PADDING = { top: 8, right: 4, bottom: 18, left: 4 }
const PLOT_W = W - PADDING.left - PADDING.right
const PLOT_H = H - PADDING.top - PADDING.bottom

export default function AllowanceHistoryChart({ detachmentId, employeeId }: Props) {
  const [points, setPoints] = useState<HistoryPoint[] | null>(null)
  const [loading, setLoading] = useState(true)
  const [err, setErr] = useState<string | null>(null)

  useEffect(() => {
    let cancelled = false
    setLoading(true); setErr(null)
    fetchAllowanceHistory(detachmentId, employeeId)
      .then((data) => { if (!cancelled) { setPoints(data); setLoading(false) } })
      .catch((e) => {
        if (cancelled || isNextRedirect(e)) return // signed out: requireAdmin() redirects, navigation in progress
        addBreadcrumbLazy('load.failed', 'allowance-history:chart')
        setErr(actionFailureText(e, loadFailedText('the history')))
        setLoading(false)
      })
    return () => { cancelled = true }
  }, [detachmentId, employeeId])

  if (loading) {
    return (
      <p role="status" aria-live="polite" className="text-xs text-gray-400 italic">
        Loading 12-month history…
      </p>
    )
  }
  if (err) {
    return (
      <Alert variant="destructive" className="text-xs">
        <AlertTitle>Couldn&apos;t load history</AlertTitle>
        <AlertDescription>{err}</AlertDescription>
      </Alert>
    )
  }
  if (!points || points.every((p) => p.total === null)) {
    return (
      <p className="text-xs text-gray-500 italic">
        No edit history yet — values will appear here once Client / Agency are saved.
      </p>
    )
  }

  const maxTotal = Math.max(1, ...points.map((p) => p.total ?? 0))
  const yScale = (v: number) => PADDING.top + PLOT_H - (v / maxTotal) * PLOT_H
  const xStep = PLOT_W / Math.max(1, points.length - 1)
  const xAt = (i: number) => PADDING.left + i * xStep

  const segments: Array<{ x: number; y: number }[]> = []
  let current: { x: number; y: number }[] = []
  for (let i = 0; i < points.length; i++) {
    const p = points[i]
    if (p.total === null) {
      if (current.length > 0) { segments.push(current); current = [] }
    } else {
      current.push({ x: xAt(i), y: yScale(p.total) })
    }
  }
  if (current.length > 0) segments.push(current)

  const labelEvery = Math.ceil(points.length / 4)
  const latestNonNull = [...points].reverse().find((p) => p.total !== null)

  return (
    <div className="space-y-2">
      <svg
        width="100%"
        viewBox={`0 0 ${W} ${H}`}
        className="block bg-gray-50 border border-gray-200 rounded"
        role="img"
        aria-labelledby="allowance-history-summary"
      >
        <title>12-month allowance Total Actual history</title>
        {/* Gridline at max */}
        <line x1={PADDING.left} x2={W - PADDING.right} y1={yScale(maxTotal)} y2={yScale(maxTotal)}
              stroke="#e5e7eb" strokeDasharray="2,2" />
        {/* Gridline at 0 */}
        <line x1={PADDING.left} x2={W - PADDING.right} y1={yScale(0)} y2={yScale(0)}
              stroke="#e5e7eb" />

        {/* Data lines */}
        {segments.map((seg, i) => (
          <polyline
            key={i}
            fill="none"
            stroke="#16a34a"
            strokeWidth="1.5"
            points={seg.map((pt) => `${pt.x},${pt.y}`).join(' ')}
          />
        ))}
        {/* Data points */}
        {segments.flat().map((pt, i) => (
          <circle key={i} cx={pt.x} cy={pt.y} r="2" fill="#16a34a" />
        ))}

        {/* X-axis month labels */}
        {points.map((p, i) =>
          i % labelEvery === 0 || i === points.length - 1 ? (
            <text
              key={p.month}
              x={xAt(i)}
              y={H - 4}
              fontSize="9"
              textAnchor="middle"
              fill="#6b7280"
            >
              {p.month.slice(2)}
            </text>
          ) : null,
        )}
      </svg>
      <p id="allowance-history-summary" className="text-[10px] text-gray-500">
        Y-axis: ₱0 to {formatAllowance(String(maxTotal))} · Total Actual (client + agency).
        {latestNonNull && ` Latest: ${formatAllowance(String(latestNonNull.total))}.`}
      </p>

      {/* Hidden data table — visible to screen readers + Cmd+F, invisible visually.
          The SVG alone communicates one summary value; this table makes every
          monthly point accessible. */}
      <table className="sr-only">
        <caption>12-month allowance Total Actual history, monthly values</caption>
        <thead>
          <tr>
            <th scope="col">Month</th>
            <th scope="col">Total Actual</th>
          </tr>
        </thead>
        <tbody>
          {points.map((p) => (
            <tr key={p.month}>
              <td>{p.month}</td>
              <td>{p.total !== null ? formatAllowance(String(p.total)) : 'no data'}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}
