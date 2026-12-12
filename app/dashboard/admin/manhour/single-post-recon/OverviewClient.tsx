// app/dashboard/admin/manhour/single-post-recon/OverviewClient.tsx
'use client'
import { useMemo, useState } from 'react'
import Link from 'next/link'
import { FLAG_LABELS, SEVERITY } from '@/lib/manhour/single-post-recon'
import type { OverviewRow, FlagCode } from '@/lib/manhour/single-post-recon'
import { useDisplayPrefs } from '@/components/settings/DisplayPrefsProvider'
import { densityPadY } from '@/lib/ui/density'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'

const PAGE = 25
const TONE: Record<string, string> = {
  high: 'bg-rose-100 text-rose-800 ring-rose-200',
  medium: 'bg-amber-100 text-amber-800 ring-amber-200',
  low: 'bg-gray-100 text-gray-700 ring-gray-200',
}
const SEVERITY_WEIGHT: Record<string, number> = { high: 3, medium: 2, low: 1 }

function severityWeight(row: OverviewRow): number {
  return (Object.entries(row.byFlag) as [FlagCode, number][]).reduce(
    (sum, [f, n]) => sum + n * (SEVERITY_WEIGHT[SEVERITY[f]] ?? 0),
    0,
  )
}

export function OverviewClient({
  overview, period, prevAnchor, nextAnchor, totalFlags,
}: {
  overview: OverviewRow[]
  period: { from: string; to: string }
  prevAnchor: string
  nextAnchor: string
  totalFlags: number
}) {
  const { tableDensity } = useDisplayPrefs()
  const padY = densityPadY(tableDensity, 'py-2')

  const [page, setPage] = useState(0)
  const [activeFlags, setActiveFlags] = useState<Set<FlagCode>>(new Set())

  // Sort by severity weight desc, tiebreak total desc.
  const sorted = useMemo(
    () => [...overview].sort((a, b) => severityWeight(b) - severityWeight(a) || b.total - a.total),
    [overview],
  )

  // All flag codes that appear anywhere in this data set (for chip rendering).
  const allFlags = useMemo<FlagCode[]>(() => {
    const seen = new Set<FlagCode>()
    for (const r of sorted) {
      for (const f of Object.keys(r.byFlag) as FlagCode[]) seen.add(f)
    }
    // Sort chips by severity desc then label asc.
    return Array.from(seen).sort(
      (a, b) => (SEVERITY_WEIGHT[SEVERITY[b]] ?? 0) - (SEVERITY_WEIGHT[SEVERITY[a]] ?? 0) || FLAG_LABELS[a].localeCompare(FLAG_LABELS[b]),
    )
  }, [sorted])

  // How many posts have each flag (for chip count badge).
  const flagPostCounts = useMemo<Partial<Record<FlagCode, number>>>(() => {
    const counts: Partial<Record<FlagCode, number>> = {}
    for (const r of sorted) {
      for (const f of Object.keys(r.byFlag) as FlagCode[]) {
        counts[f] = (counts[f] ?? 0) + 1
      }
    }
    return counts
  }, [sorted])

  const toggleFlag = (f: FlagCode) => {
    setActiveFlags((prev) => {
      const next = new Set(prev)
      next.has(f) ? next.delete(f) : next.add(f)
      return next
    })
    setPage(0)
  }
  const clearFlags = () => { setActiveFlags(new Set()); setPage(0) }

  const filtered = useMemo(
    () => activeFlags.size === 0
      ? sorted
      : sorted.filter((r) => Array.from(activeFlags).some((f) => (r.byFlag[f] ?? 0) > 0)),
    [sorted, activeFlags],
  )

  const pages = Math.max(1, Math.ceil(filtered.length / PAGE))
  const rows = filtered.slice(page * PAGE, page * PAGE + PAGE)

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="inline-flex items-center gap-2 text-sm">
          <Link href={`?d=${prevAnchor}`} className={cn('rounded border border-gray-200 px-2 py-1 hover:bg-gray-50 inline-flex items-center', TAP_MD)}>←</Link>
          <span className="font-medium text-gray-800">{period.from} – {period.to}</span>
          <Link href={`?d=${nextAnchor}`} className={cn('rounded border border-gray-200 px-2 py-1 hover:bg-gray-50 inline-flex items-center', TAP_MD)}>→</Link>
        </div>
        <span className="text-xs text-gray-500">{overview.length} flagged posts · {totalFlags} flags</span>
      </div>

      {overview.length === 0 ? (
        <div className="rounded-lg border border-dashed border-gray-300 p-8 text-center text-sm text-gray-500">
          No single-post integrity flags this period.
        </div>
      ) : (
        <>
          {/* Flag-type filter chips */}
          {allFlags.length > 0 && (
            <div className="flex flex-wrap items-center gap-1.5">
              {allFlags.map((f) => {
                const active = activeFlags.has(f)
                return (
                  <button
                    key={f}
                    type="button"
                    onClick={() => toggleFlag(f)}
                    className={cn(
                      `inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-[11px] font-medium ring-1 transition-colors ${
                        active
                          ? 'bg-indigo-600 text-white ring-indigo-600'
                          : 'bg-white text-gray-600 ring-gray-200 hover:bg-gray-50'
                      }`,
                      TAP_MD,
                    )}
                  >
                    {FLAG_LABELS[f]}
                    <span className={`rounded-full px-1 text-[10px] ${active ? 'bg-indigo-500 text-white' : 'bg-gray-100 text-gray-500'}`}>
                      {flagPostCounts[f] ?? 0}
                    </span>
                  </button>
                )
              })}
              {activeFlags.size > 0 && (
                <button
                  type="button"
                  onClick={clearFlags}
                  className={cn('rounded-full px-2.5 py-0.5 text-[11px] text-gray-500 underline hover:text-gray-700', TAP_MD)}
                >
                  Clear
                </button>
              )}
            </div>
          )}

          <div className="overflow-x-auto rounded-lg border border-gray-200">
            <table className="min-w-full text-sm">
              <thead className="bg-gray-50 text-left text-xs text-gray-500">
                <tr><th className={`px-3 ${padY}`}>Detachment</th><th className={`px-3 ${padY}`}>Client</th><th className={`px-3 ${padY}`}>Flags</th><th className={`px-3 ${padY}`}></th></tr>
              </thead>
              <tbody className="divide-y divide-gray-100">
                {rows.map((r) => (
                  <tr key={r.detachment_id} className="hover:bg-gray-50">
                    <td className={`px-3 ${padY} font-medium text-gray-900`}>{r.detachment_name}</td>
                    <td className={`px-3 ${padY} text-gray-600`}>{r.client_name ?? '—'}</td>
                    <td className={`px-3 ${padY}`}>
                      <span className="flex flex-wrap gap-1">
                        {(Object.entries(r.byFlag) as [FlagCode, number][]).map(([f, n]) => (
                          <span key={f} className={`inline-flex items-center rounded-full px-2 py-0.5 text-[11px] ring-1 ${TONE[SEVERITY[f]]}`}>
                            {FLAG_LABELS[f]} {n}
                          </span>
                        ))}
                      </span>
                    </td>
                    <td className={`px-3 ${padY} text-right`}>
                      <Link href={`/dashboard/admin/manhour/single-post-recon/${r.detachment_id}?d=${period.from}`}
                        className={cn('text-indigo-600 hover:underline inline-flex items-center', TAP_MD)}>View →</Link>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {pages > 1 && (
            <div className="flex items-center justify-end gap-2 text-xs">
              <button disabled={page === 0} onClick={() => setPage((p) => p - 1)} className={cn('rounded border border-gray-200 px-2 py-1 disabled:opacity-40', TAP_MD)}>Prev</button>
              <span className="text-gray-500">Page {page + 1} / {pages}</span>
              <button disabled={page >= pages - 1} onClick={() => setPage((p) => p + 1)} className={cn('rounded border border-gray-200 px-2 py-1 disabled:opacity-40', TAP_MD)}>Next</button>
            </div>
          )}
        </>
      )}
    </div>
  )
}
