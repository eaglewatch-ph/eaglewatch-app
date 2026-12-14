'use client'

import { useEffect, useState } from 'react'
import { fetchCrossDetachmentAllowance } from '@/lib/allowance/cross-detachment-actions'
import type { CrossDetachmentAllowanceRow } from '@/lib/allowance/cross-detachment'
import { formatAllowance } from '@/lib/allowance/format'
import { POSITION_SHORT, type Position } from '@/lib/allowance/types'
import { whenStreamSettled } from '@/lib/ui/stream-settled'
import { cn } from '@/lib/utils'
import ResponsiveTable, { type RTColumn } from '@/components/cards/responsive-table'
import { Button } from '@/components/ui/button'
import { Panel } from '@/components/ui/panel'
import { Skeleton } from '@/components/ui/skeleton'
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

  const title = 'Allowance across detachments'
  if (loading) {
    return (
      <Panel title={title} titleAs="h3">
        <div className="space-y-2">
          <Skeleton className="h-4 w-3/4" />
          <Skeleton className="h-4 w-2/3" />
          <Skeleton className="h-4 w-1/2" />
        </div>
      </Panel>
    )
  }
  if (error) {
    return (
      <Panel title={title} titleAs="h3">
        <div className="space-y-2">
          <p className="text-xs text-danger-fg">{error}</p>
          <Button type="button" variant="outline" size="sm" className={TAP_MD} onClick={() => setRetryTick((t) => t + 1)}>
            Try again
          </Button>
        </div>
      </Panel>
    )
  }
  if (!rows || rows.length === 0) {
    return (
      <Panel title={title} titleAs="h3">
        <p className="text-xs text-muted-foreground">Not currently assigned to any detachment.</p>
      </Panel>
    )
  }

  const dash = <span className="text-muted-foreground">—</span>
  const columns: RTColumn<CrossDetachmentAllowanceRow>[] = [
    {
      id: 'detachment',
      label: 'Detachment',
      card: 'name',
      render: (r) => (
        <a
          href={`/dashboard/admin/clients/detachments/${r.detachment_id}?tab=supervisors`}
          className={cn(TAP_MD, 'inline-flex items-center break-words text-link hover:underline')}
        >
          {r.detachment_name}
        </a>
      ),
    },
    {
      id: 'position',
      label: 'Position',
      render: (r) => (r.position && r.position in POSITION_SHORT ? POSITION_SHORT[r.position as Position] : r.position ?? '—'),
    },
    {
      id: 'shift',
      label: 'Shift',
      render: (r) => r.shift ?? <span className="italic text-muted-foreground">—</span>,
    },
    {
      id: 'handled',
      label: 'Handled',
      align: 'right',
      tdClassName: 'tabular-nums',
      render: (r) => (r.handled === null ? <span className="italic text-muted-foreground">n/a</span> : r.handled),
    },
    {
      id: 'standard',
      label: 'Standard',
      align: 'right',
      tdClassName: 'tabular-nums',
      render: (r) => {
        // Pool (plan E2): a sub row of a person also tier-paid on the main is judged once, on the main.
        const counted = r.pool?.kind === 'counted-on-main' ? r.pool : null
        if (counted) {
          return (
            <a
              href={`/dashboard/admin/clients/detachments/${counted.mainId}?tab=supervisors`}
              className={cn(TAP_MD, 'inline-flex items-center text-xs italic text-link hover:underline')}
            >
              Counted on {counted.mainName}
            </a>
          )
        }
        if (r.standard === null) return <span className="italic text-muted-foreground">n/a</span>
        if (r.standard === 'Pro-Rated') return <span className="italic text-warning-fg">Pro-Rated</span>
        return formatAllowance(r.standard)
      },
    },
    {
      id: 'client',
      label: 'Client',
      align: 'right',
      tdClassName: 'tabular-nums',
      render: (r) => (r.client_subsidized ? formatAllowance(r.client_subsidized) : dash),
    },
    {
      id: 'agency',
      label: 'Agency',
      align: 'right',
      tdClassName: 'tabular-nums',
      render: (r) => (r.agency_subsidized ? formatAllowance(r.agency_subsidized) : dash),
    },
    {
      id: 'total',
      label: 'Total',
      align: 'right',
      tdClassName: 'tabular-nums font-semibold',
      render: (r) => {
        const counted = r.pool?.kind === 'counted-on-main' ? r.pool : null
        const pooledMain = r.pool?.kind === 'main-pooled' ? r.pool : null
        const shownTotal = counted ? counted.own_total_actual : r.total_actual
        return (
          <>
            {shownTotal !== null && shownTotal !== undefined ? formatAllowance(String(shownTotal)) : dash}
            {pooledMain && pooledMain.included_total > 0 && (
              <span className="block text-xs font-normal text-muted-foreground">
                includes {formatAllowance(String(pooledMain.included_total))} recorded on {pooledMain.included.map((i) => i.name).join(', ')}
              </span>
            )}
          </>
        )
      },
    },
    {
      id: 'excess',
      label: 'Excess',
      align: 'right',
      tdClassName: 'tabular-nums font-semibold',
      render: (r) => (
        <span
          className={
            r.excess_lacking === null
              ? 'text-muted-foreground'
              : r.excess_lacking < 0
              ? 'text-danger-fg'
              : r.excess_lacking > 0
              ? 'text-success-fg'
              : 'text-foreground'
          }
        >
          {r.excess_lacking === null ? '—' : formatAllowance(String(r.excess_lacking))}
        </span>
      ),
    },
  ]

  return (
    <Panel title={title} titleAs="h3">
      <p className="mb-3 text-xs text-muted-foreground">
        Computed from live IDOF headcount. Edit on the detachment&apos;s Supervisors tab.
      </p>
      <ResponsiveTable columns={columns} rows={rows} rowKey={(r) => `${r.detachment_id}-${r.position ?? ''}`} />
    </Panel>
  )
}
