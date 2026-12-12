'use client'
import { useState } from 'react'
import Link from 'next/link'
import { halfMonthLabel, seriesDelta } from '@/lib/manhour/crosscheck-trend'
import type { Series, Metric, SeriesPoint } from '@/lib/manhour/crosscheck-trend'
import { ScrollHintRow } from '@/components/ui/ScrollHintRow'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'

const PAGE = 15
const cellVal = (p: SeriesPoint | undefined, metric: Metric): number | null => {
  if (!p) return null
  if (metric === 'rate') return p.rate
  // count: return null (→ "—") for a no-data bucket (no scans AND count=0)
  // so it's distinguishable from a genuine zero (scans happened, just no violations)
  return p.observedShifts === null && p.count === 0 ? null : p.count
}
const fmt = (v: number | null, metric: Metric) =>
  v === null ? '—' : metric === 'rate' ? v.toFixed(1) : String(v)

export function CrosscheckTrendTable({
  series, buckets, metric, hrefFor,
}: {
  series: Series[]
  buckets: string[]
  metric: Metric
  /** Optional drill-down link per series key (null = plain text). */
  hrefFor?: (groupKey: string) => string | null
}) {
  const [page, setPage] = useState(0)
  const sortKey = (s: Series): number => {
    const d = seriesDelta(s.points, metric)
    if (d) return d.latest
    const vals = s.points.map((p) => cellVal(p, metric)).filter((v): v is number => v !== null)
    return vals.length ? vals[vals.length - 1] : -1
  }
  const sorted = [...series].sort((a, b) => sortKey(b) - sortKey(a))
  const pages = Math.max(1, Math.ceil(sorted.length / PAGE))
  const rows = sorted.slice(page * PAGE, page * PAGE + PAGE)
  if (sorted.length === 0) return null

  return (
    <div className="space-y-2">
      <h3 className="text-xs font-semibold uppercase tracking-wide text-gray-500">Details</h3>
      <ScrollHintRow className="max-h-[28rem] overflow-y-auto rounded-lg border border-gray-200">
        <table className="min-w-full border-separate border-spacing-0 text-xs">
          <thead>
            <tr className="bg-gray-50 text-gray-500">
              <th className="sticky left-0 top-0 z-20 border-b border-gray-200 bg-gray-50 px-3 py-2 text-left font-medium">Series</th>
              {buckets.map((b) => (
                <th key={b} className="sticky top-0 z-10 whitespace-nowrap border-b border-gray-200 bg-gray-50 px-2 py-2 text-right font-medium">{halfMonthLabel(b)}</th>
              ))}
              <th className="sticky top-0 z-10 border-b border-gray-200 bg-gray-50 px-2 py-2 text-right font-medium">Δ</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((s) => {
              const byBucket = new Map(s.points.map((p) => [p.bucketKey, p]))
              const d = seriesDelta(s.points, metric)
              const href = hrefFor?.(s.groupKey) ?? null
              return (
                <tr key={s.groupKey} className="hover:bg-gray-50">
                  <td className="sticky left-0 z-10 border-b border-gray-100 bg-white px-3 py-1.5 font-medium text-gray-900">
                    {href
                      ? <Link href={href} className={cn('inline-flex items-center text-indigo-700 hover:underline', TAP_MD)}>{s.label}</Link>
                      : s.label}
                  </td>
                  {buckets.map((b) => (
                    <td key={b} className="border-b border-gray-100 px-2 py-1.5 text-right tabular-nums text-gray-700">{fmt(cellVal(byBucket.get(b), metric), metric)}</td>
                  ))}
                  <td className={'border-b border-gray-100 px-2 py-1.5 text-right tabular-nums font-medium ' + (d ? (d.delta < 0 ? 'text-emerald-600' : d.delta > 0 ? 'text-rose-600' : 'text-gray-400') : 'text-gray-300')}>
                    {d ? `${d.delta < 0 ? '▼' : d.delta > 0 ? '▲' : ''}${fmt(Math.abs(d.delta), metric)}` : '—'}
                  </td>
                </tr>
              )
            })}
          </tbody>
        </table>
      </ScrollHintRow>
      {pages > 1 && (
        <div className="flex items-center justify-end gap-2 text-xs">
          <button disabled={page === 0} onClick={() => setPage((p) => p - 1)} className={cn('rounded border border-gray-200 px-2 py-1 disabled:opacity-40', TAP_MD)}>Prev</button>
          <span className="text-gray-500">Page {page + 1} / {pages}</span>
          <button disabled={page >= pages - 1} onClick={() => setPage((p) => p + 1)} className={cn('rounded border border-gray-200 px-2 py-1 disabled:opacity-40', TAP_MD)}>Next</button>
        </div>
      )}
    </div>
  )
}
