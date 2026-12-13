'use client'

import { useEffect, useState } from 'react'
import Link from 'next/link'
import { getEmployeePanelData, type EmployeePanelData } from './panel-data'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'
import { whenStreamSettled } from '@/lib/ui/stream-settled'
import { Panel } from '@/components/ui/panel'
import { StatusChip, type StatusTone } from '@/components/ui/status-chip'
import { LoadFailedAlert } from '@/components/ui/load-failed-alert'
import { PhtDate } from '@/components/datetime/PhtDate'

function Skeleton() {
  return (
    <div className="animate-pulse space-y-3 p-4">
      <div className="grid grid-cols-2 gap-4">
        <div className="h-20 rounded bg-muted" />
        <div className="h-20 rounded bg-muted" />
      </div>
    </div>
  )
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

function statusTone(status: string): StatusTone {
  if (status === 'flagged') return 'danger'
  if (status === 'needs_review' || status === 'pending') return 'warning'
  if (status === 'approved' || status === 'acknowledged') return 'success'
  return 'neutral'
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
  // Bumped by Retry: re-runs the fetch for this row only.
  const [attempt, setAttempt] = useState(0)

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
  }, [id, attempt])

  if (loading) return <Skeleton />
  if (!data) {
    return (
      <div className="p-4">
        <LoadFailedAlert what="this employee's recent activity" onRetry={() => setAttempt((n) => n + 1)} />
      </div>
    )
  }

  const allClear = data.pendingMovements === 0 && data.flaggedMovements === 0 && data.pendingRequests === 0
  const totalMovements = data.pendingMovements + data.flaggedMovements
  const movTone: StatusTone = data.flaggedMovements > 0 ? 'danger' : data.pendingMovements > 0 ? 'warning' : 'neutral'
  const reqTone: StatusTone = data.pendingRequests > 0 ? 'warning' : 'neutral'
  const qParam = guardCode ? `?q=${encodeURIComponent(guardCode)}` : ''
  const linkClass = cn(TAP_MD, 'inline-flex items-center gap-2 rounded-md border bg-card px-3 py-1.5 text-sm font-medium hover:bg-muted')

  return (
    <div className="space-y-4 border-t bg-muted px-4 py-4">
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <Panel title="Needs attention" titleAs="h3">
          {allClear ? (
            <StatusChip tone="success">All clear</StatusChip>
          ) : (
            <ul className="space-y-0.5 text-sm">
              {data.pendingMovements > 0 && <li>{data.pendingMovements} pending movement{data.pendingMovements !== 1 ? 's' : ''}</li>}
              {data.flaggedMovements > 0 && <li className="text-danger-fg">{data.flaggedMovements} flagged movement{data.flaggedMovements !== 1 ? 's' : ''}</li>}
              {data.pendingRequests > 0 && <li>{data.pendingRequests} pending request{data.pendingRequests !== 1 ? 's' : ''}</li>}
            </ul>
          )}
        </Panel>

        <Panel title="Recent activity" titleAs="h3">
          {data.recentActivity.length === 0 ? (
            <p className="text-sm text-muted-foreground">No recent activity</p>
          ) : (
            <ul className="space-y-1.5">
              {data.recentActivity.map((item) => (
                <li key={item.id} className="flex flex-wrap items-center gap-2 text-sm">
                  <span className="min-w-0 break-words">{item.type}</span>
                  <StatusChip tone={statusTone(item.status)} icon={item.status === 'needs_review' ? 'attention' : undefined}>
                    {STATUS_LABEL[item.status] ?? item.status}
                  </StatusChip>
                  <PhtDate instant={item.date} className="ml-auto whitespace-nowrap text-xs text-muted-foreground" />
                </li>
              ))}
            </ul>
          )}
        </Panel>
      </div>

      {/* Action bar */}
      <div className="flex flex-wrap items-center gap-2">
        <Link href={`/dashboard/admin/deployment/guard-movement${qParam}`} className={linkClass}>
          Movements <StatusChip tone={movTone}>{totalMovements}</StatusChip>
        </Link>
        <Link href={`/dashboard/admin/deployment/guard-request${qParam}`} className={linkClass}>
          Guard requests <StatusChip tone={reqTone}>{data.pendingRequests}</StatusChip>
        </Link>
      </div>
    </div>
  )
}
