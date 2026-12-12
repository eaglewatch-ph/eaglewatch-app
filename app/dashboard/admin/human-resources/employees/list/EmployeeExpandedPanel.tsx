'use client'

import { useEffect, useState } from 'react'
import Link from 'next/link'
import { getEmployeePanelData, type EmployeePanelData } from './panel-data'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'
import { whenStreamSettled } from '@/lib/ui/stream-settled'

function Skeleton() {
  return (
    <div className="animate-pulse space-y-3 p-4">
      <div className="grid grid-cols-2 gap-4">
        <div className="h-20 bg-gray-100 rounded" />
        <div className="h-20 bg-gray-100 rounded" />
      </div>
    </div>
  )
}

function ActivityDot({ status }: { status: string }) {
  const cls =
    status === 'flagged' ? 'bg-red-500' :
    status === 'needs_review' ? 'bg-orange-400' :
    status === 'pending' ? 'bg-yellow-400' :
    status === 'approved' || status === 'acknowledged' ? 'bg-green-400' :
    'bg-gray-300'
  return <span className={`inline-block w-2 h-2 rounded-full flex-shrink-0 ${cls}`} />
}

const STATUS_LABEL: Record<string, string> = {
  pending: 'Pending',
  flagged: 'Flagged',
  needs_review: 'Needs review',
  acknowledged: 'Acknowledged',
  approved: 'Approved',
  cancelled: 'Cancelled',
  withdrawn: 'Withdrawn',
  approved_back_to_duty: 'Approved BTD',
  back_to_duty: 'Back to duty',
}

function formatDate(iso: string): string {
  return new Date(iso).toLocaleDateString('en-PH', {
    timeZone: 'Asia/Manila',
    month: 'short', day: 'numeric', year: 'numeric',
  })
}

export default function EmployeeExpandedPanel({
  id,
  guardCode,
}: {
  id: string
  guardCode: string | null
}) {
  const [data, setData] = useState<EmployeePanelData | null>(null)
  const [loading, setLoading] = useState(true)

  useEffect(() => {
    let cancelled = false
    setLoading(true)
    // Opens on page load via ?row=: not before the page has finished streaming
    // in (lib/ui/stream-settled.ts).
    whenStreamSettled()
      .then(() => (cancelled ? undefined : getEmployeePanelData(id)))
      .then((d) => { if (!cancelled && d !== undefined) { setData(d); setLoading(false) } })
      .catch(() => { if (!cancelled) { setData(null); setLoading(false) } })
    return () => { cancelled = true }
  }, [id])

  if (loading) return <Skeleton />
  if (!data) return <p className="p-4 text-sm text-gray-400">Failed to load panel data.</p>

  const allClear = data.pendingMovements === 0 && data.flaggedMovements === 0 && data.pendingRequests === 0
  const totalMovements = data.pendingMovements + data.flaggedMovements
  const movTone = data.flaggedMovements > 0 ? 'bg-red-100 text-red-700' : data.pendingMovements > 0 ? 'bg-yellow-100 text-yellow-700' : 'bg-gray-100 text-gray-500'
  const reqTone = data.pendingRequests > 0 ? 'bg-yellow-100 text-yellow-700' : 'bg-gray-100 text-gray-500'
  const qParam = guardCode ? `?q=${encodeURIComponent(guardCode)}` : ''

  return (
    <div className="border-t border-gray-100 bg-gray-50 px-4 py-4 space-y-4">
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
        {/* Needs attention */}
        <div className={`rounded-lg border p-3 ${allClear ? 'bg-green-50 border-green-200' : 'bg-amber-50 border-amber-200'}`}>
          <p className="text-[10px] uppercase tracking-wide text-gray-400 font-semibold mb-2">Needs attention</p>
          {allClear ? (
            <p className="text-sm font-medium text-green-700">✓ All clear</p>
          ) : (
            <ul className="space-y-0.5 text-sm text-amber-800">
              {data.pendingMovements > 0 && <li>{data.pendingMovements} pending movement{data.pendingMovements !== 1 ? 's' : ''}</li>}
              {data.flaggedMovements > 0 && <li className="text-red-700">{data.flaggedMovements} flagged movement{data.flaggedMovements !== 1 ? 's' : ''}</li>}
              {data.pendingRequests > 0 && <li>{data.pendingRequests} pending request{data.pendingRequests !== 1 ? 's' : ''}</li>}
            </ul>
          )}
        </div>

        {/* Recent activity */}
        <div className="bg-white rounded-lg border border-gray-200 p-3">
          <p className="text-[10px] uppercase tracking-wide text-gray-400 font-semibold mb-2">Recent activity</p>
          {data.recentActivity.length === 0 ? (
            <p className="text-sm text-gray-400">No recent activity</p>
          ) : (
            <ul className="space-y-1.5">
              {data.recentActivity.map((item) => (
                <li key={item.id} className="flex items-center gap-2 text-sm">
                  <ActivityDot status={item.status} />
                  <span className="text-gray-700">{item.type}</span>
                  <span className="text-gray-400 text-xs">·</span>
                  <span className="text-gray-500 text-xs">{STATUS_LABEL[item.status] ?? item.status}</span>
                  <span className="ml-auto text-[11px] text-gray-400 whitespace-nowrap">{formatDate(item.date)}</span>
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>

      {/* Action bar */}
      <div className="flex flex-wrap items-center gap-2">
        <Link
          href={`/dashboard/admin/deployment/guard-movement${qParam}`}
          className={cn(TAP_MD, `inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-sm font-medium ${movTone}`)}
        >
          Movements <span className={`rounded-full px-1.5 text-xs font-bold ${movTone}`}>{totalMovements}</span> →
        </Link>
        <Link
          href={`/dashboard/admin/deployment/guard-request${qParam}`}
          className={cn(TAP_MD, `inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-sm font-medium ${reqTone}`)}
        >
          Guard Requests <span className={`rounded-full px-1.5 text-xs font-bold ${reqTone}`}>{data.pendingRequests}</span> →
        </Link>
        <span className="ml-auto text-[11px] text-gray-400">Profile → name link · Edit → Actions ▾ on the row</span>
      </div>
    </div>
  )
}
