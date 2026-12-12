'use client'

import { useEffect, useState } from 'react'
import { fetchCrossDetachmentAllowance } from '@/lib/allowance/cross-detachment-actions'
import type { CrossDetachmentAllowanceRow } from '@/lib/allowance/cross-detachment'
import { formatAllowance } from '@/lib/allowance/format'
import { POSITION_SHORT, type Position } from '@/lib/allowance/types'
import { whenStreamSettled } from '@/lib/ui/stream-settled'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'
import { actionFailureText, loadFailedText } from '@/lib/ui/failure-text'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'

// Client-component + server-action version of the previous async-server-
// component. The action fires in useEffect so a transient query failure
// surfaces as an inline error here rather than poisoning the parent page
// render.

export default function AllowanceAcrossDetachmentsClient({
  employeeId,
}: {
  employeeId: string
}) {
  const [rows, setRows] = useState<CrossDetachmentAllowanceRow[] | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  // "Try again" re-runs the load effect (same pattern as SubmissionDrawer / CoguardsModal).
  const [retryTick, setRetryTick] = useState(0)

  useEffect(() => {
    let cancelled = false
    setLoading(true)
    setError(null)
    // Not before the page has finished streaming in (lib/ui/stream-settled.ts).
    whenStreamSettled()
      .then(() => (cancelled ? null : fetchCrossDetachmentAllowance(employeeId)))
      .then((result) => {
        if (cancelled || !result) return
        setRows(result.rows)
        setLoading(false)
      })
      .catch((err) => {
        if (cancelled) return
        addBreadcrumbLazy('load.failed', 'allowance-across-detachments:load')
        setError(actionFailureText(err, loadFailedText('the allowance across detachments')))
        setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [employeeId, retryTick])

  if (loading) {
    return (
      <section className="bg-white border border-gray-200 rounded-xl p-4">
        <h3 className="text-sm font-semibold text-gray-900 mb-2">Allowance across detachments</h3>
        <div className="space-y-2 animate-pulse">
          <div className="h-4 w-3/4 bg-gray-100 rounded" />
          <div className="h-4 w-2/3 bg-gray-100 rounded" />
          <div className="h-4 w-1/2 bg-gray-100 rounded" />
        </div>
      </section>
    )
  }
  if (error) {
    return (
      <section className="bg-white border border-rose-200 rounded-xl p-4">
        <h3 className="text-sm font-semibold text-gray-900 mb-2">Allowance across detachments</h3>
        <div className="space-y-2">
          <p className="text-xs text-rose-600">{error}</p>
          <button
            type="button"
            onClick={() => setRetryTick((t) => t + 1)}
            className={cn('rounded-md border border-slate-300 px-3 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-50', TAP_MD)}
          >
            Try again
          </button>
        </div>
      </section>
    )
  }
  if (!rows || rows.length === 0) {
    return (
      <section className="bg-white border border-gray-200 rounded-xl p-4">
        <h3 className="text-sm font-semibold text-gray-900 mb-2">Allowance across detachments</h3>
        <p className="text-xs text-gray-500">Not currently assigned to any detachment.</p>
      </section>
    )
  }

  return (
    <section className="bg-white border border-gray-200 rounded-xl overflow-hidden">
      <header className="px-4 py-3 bg-gray-50 border-b border-gray-200">
        <h3 className="text-sm font-semibold text-gray-900">Allowance across detachments</h3>
        <p className="text-xs text-gray-500 mt-0.5">
          Computed from live IDOF headcount. Edit on the detachment&apos;s Supervisors tab.
        </p>
      </header>
      <table className="w-full text-sm">
        <thead className="bg-gray-50 text-xs uppercase text-gray-500">
          <tr>
            <th className="text-left px-3 py-2">Detachment</th>
            <th className="text-left px-3 py-2">Position</th>
            <th className="text-left px-3 py-2">Shift</th>
            <th className="text-right px-3 py-2">Handled</th>
            <th className="text-right px-3 py-2">Standard</th>
            <th className="text-right px-3 py-2">Client</th>
            <th className="text-right px-3 py-2">Agency</th>
            <th className="text-right px-3 py-2">Total</th>
            <th className="text-right px-3 py-2">Excess</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-gray-100">
          {rows.map((r) => {
            const positionLabel =
              r.position && r.position in POSITION_SHORT
                ? POSITION_SHORT[r.position as Position]
                : r.position ?? '—'
            // Pool (plan E2): a sub row of a person also tier-paid on the main is judged once, on the main.
            const counted = r.pool?.kind === 'counted-on-main' ? r.pool : null
            const pooledMain = r.pool?.kind === 'main-pooled' ? r.pool : null
            const shownTotal = counted ? counted.own_total_actual : r.total_actual
            return (
              <tr key={`${r.detachment_id}-${r.position ?? ''}`}>
                <td className="px-3 py-2">
                  <a
                    href={`/dashboard/admin/clients/detachments/${r.detachment_id}?tab=supervisors`}
                    className={cn(TAP_MD, 'inline-flex items-center text-blue-700 hover:underline')}
                  >
                    {r.detachment_name}
                  </a>
                </td>
                <td className="px-3 py-2 text-gray-700">{positionLabel}</td>
                <td className="px-3 py-2 text-gray-500">
                  {r.shift ?? <span className="text-gray-300 italic">—</span>}
                </td>
                <td className="px-3 py-2 text-right tabular-nums">
                  {r.handled === null ? <span className="text-gray-400 italic">n/a</span> : r.handled}
                </td>
                <td className="px-3 py-2 text-right tabular-nums">
                  {counted ? (
                    <a
                      href={`/dashboard/admin/clients/detachments/${counted.mainId}?tab=supervisors`}
                      className={cn(TAP_MD, 'inline-flex items-center text-xs italic text-blue-700 hover:underline')}
                    >
                      Counted on {counted.mainName}
                    </a>
                  ) : r.standard === null ? (
                    <span className="text-gray-400 italic">n/a</span>
                  ) : r.standard === 'Pro-Rated' ? (
                    <span className="text-amber-700 italic">Pro-Rated</span>
                  ) : (
                    formatAllowance(r.standard)
                  )}
                </td>
                <td className="px-3 py-2 text-right tabular-nums">
                  {r.client_subsidized ? (
                    formatAllowance(r.client_subsidized)
                  ) : (
                    <span className="text-gray-300">—</span>
                  )}
                </td>
                <td className="px-3 py-2 text-right tabular-nums">
                  {r.agency_subsidized ? (
                    formatAllowance(r.agency_subsidized)
                  ) : (
                    <span className="text-gray-300">—</span>
                  )}
                </td>
                <td className="px-3 py-2 text-right tabular-nums font-semibold">
                  {shownTotal !== null && shownTotal !== undefined ? (
                    formatAllowance(String(shownTotal))
                  ) : (
                    <span className="text-gray-300">—</span>
                  )}
                  {pooledMain && pooledMain.included_total > 0 && (
                    <span className="block text-[10px] font-normal text-gray-500">
                      includes {formatAllowance(String(pooledMain.included_total))} recorded on {pooledMain.included.map((i) => i.name).join(', ')}
                    </span>
                  )}
                </td>
                <td
                  className={`px-3 py-2 text-right tabular-nums font-semibold ${
                    r.excess_lacking === null
                      ? 'text-gray-400'
                      : r.excess_lacking < 0
                      ? 'text-red-600'
                      : r.excess_lacking > 0
                      ? 'text-green-600'
                      : 'text-gray-700'
                  }`}
                >
                  {r.excess_lacking === null ? '—' : formatAllowance(String(r.excess_lacking))}
                </td>
              </tr>
            )
          })}
        </tbody>
      </table>
    </section>
  )
}
