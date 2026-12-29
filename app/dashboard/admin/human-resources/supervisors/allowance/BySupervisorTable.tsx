'use client'

// The By supervisor list: a table from `md`, one ListCard per assignment below it.

import { useState } from 'react'
import Link from 'next/link'
import AllowanceMathDrawer from '@/app/dashboard/admin/clients/detachments/[id]/supervisors-tab/AllowanceMathDrawer'
import ResponsiveTable, { type RTColumn } from '@/components/cards/responsive-table'
import { useDisplayPrefs } from '@/components/settings/DisplayPrefsProvider'
import { Button } from '@/components/ui/button'
import { EmptyState } from '@/components/ui/empty-state'
import { StatusChip } from '@/components/ui/status-chip'
import { excessText, formatAllowance } from '@/lib/allowance/format'
import type { ReviewRow } from '@/lib/allowance/review'
import type { DetachmentHeadcount, TierRow } from '@/lib/allowance/types'
import { useDrawerFocus } from '@/lib/hooks/use-drawer-focus'
import { densityPadY } from '@/lib/ui/density'
import { TAP_MD } from '@/lib/ui/tap-target'
import { flushPendingUrlDrafts } from '@/lib/use-url-draft'
import { useUrlParams } from '@/lib/use-url-params'
import { cn } from '@/lib/utils'

interface Props {
  /** This page's rows. */
  rows: ReviewRow[]
  // Plain object so it serialises across the server→client boundary.
  headcountByDet: Record<string, DetachmentHeadcount>
  tiers: TierRow[]
  page: number
  /** False when there is no assignment at all, filters or not. */
  hasRows: boolean
  /** The review date when it is not today. */
  headcountDate?: string
}

const keyOfRow = (r: ReviewRow) => `${r.detachment_id}-${r.employee_id}`

const dash = <span className="text-muted-foreground">—</span>
const notApplicable = <span className="text-muted-foreground">n/a</span>

// Pool (plan E2): a counted-on-main person is judged once, on the main's row.
const countedOn = (r: ReviewRow) => (r.pool?.kind === 'counted-on-main' ? r.pool : null)

function detachmentLink(detachmentId: string, label: React.ReactNode) {
  return (
    <Link href={`/dashboard/admin/clients/detachments/${detachmentId}?tab=supervisors`} className={cn(TAP_MD, 'inline-flex items-center break-words text-link hover:underline')}>
      {label}
    </Link>
  )
}

function personLink(r: ReviewRow) {
  return (
    <Link href={`/dashboard/admin/human-resources/employees/${r.employee_id}`} className={cn(TAP_MD, 'inline-flex items-center break-words text-link hover:underline')}>
      {r.full_name}
    </Link>
  )
}

function standard(r: ReviewRow) {
  const counted = countedOn(r)
  if (counted) return detachmentLink(counted.mainId, <span className="text-xs">Counted on {counted.mainName}</span>)
  if (r.standard === null) return notApplicable
  if (r.standard === 'Pro-Rated') return <span className="text-warning-fg">Pro-Rated</span>
  return formatAllowance(r.standard)
}

function totalPaid(r: ReviewRow) {
  const counted = countedOn(r)
  if (counted) {
    // The recorded amount is this row's own; it is added up on the main's row.
    if (counted.own_total_actual === null) return dash
    return (
      <span className="text-muted-foreground">
        {formatAllowance(String(counted.own_total_actual))}
        <span className="block text-xs">Added to {counted.mainName}&apos;s Actual (pool)</span>
      </span>
    )
  }
  const included = r.pool?.kind === 'main-pooled' ? r.pool.included_total : 0
  return (
    <>
      {r.total_actual !== null ? formatAllowance(String(r.total_actual)) : dash}
      {included > 0 && <span className="block text-xs text-muted-foreground">incl. {formatAllowance(String(included))} from sub-detachments</span>}
    </>
  )
}

const excessOf = (r: ReviewRow) => (countedOn(r) ? null : r.excess_lacking)

function excess(r: ReviewRow) {
  const n = excessOf(r)
  if (n === null) return dash
  return <span className={cn(n < 0 && 'font-semibold text-danger-fg', n > 0 && 'font-semibold text-success-fg')}>{excessText(n)}</span>
}

function excessChip(r: ReviewRow) {
  const n = excessOf(r)
  if (n === null) return null
  return <StatusChip tone={n < 0 ? 'danger' : n > 0 ? 'success' : 'neutral'}>{excessText(n)}</StatusChip>
}

export default function BySupervisorTable({ rows, headcountByDet, tiers, page, hasRows, headcountDate }: Props) {
  // The key, not the row: an As of change brings new rows, and the drawer must show those.
  const [openKey, setOpenKey] = useState<string | null>(null)
  const drawerFocus = useDrawerFocus()
  const { tableDensity } = useDisplayPrefs()
  const { writeParams } = useUrlParams()

  const columns: RTColumn<ReviewRow>[] = [
    {
      id: 'supervisor', label: 'Supervisor', card: 'name',
      render: (r) => (
        <span className="inline-flex flex-wrap items-center gap-x-2">
          {personLink(r)}
          {r.guard_code && <span className="font-mono text-xs text-muted-foreground" translate="no">{r.guard_code}</span>}
        </span>
      ),
      cardRender: personLink,
    },
    { id: 'code', label: 'Code', card: 'code', tableHidden: true, render: (r) => r.guard_code && <span translate="no">{r.guard_code}</span> },
    { id: 'detachment', label: 'Detachment', render: (r) => detachmentLink(r.detachment_id, r.detachment_name) },
    { id: 'where', label: 'Post', card: 'fact', tableHidden: true, render: (r) => <>{r.detachment_name} · {r.position}</> },
    { id: 'position', label: 'Position', render: (r) => r.position },
    { id: 'shift', label: 'Shift', render: (r) => (r.shift === 'DS' ? 'Day' : r.shift === 'NS' ? 'Night' : dash) },
    { id: 'handled', label: 'Guards handled', align: 'right', tdClassName: 'tabular-nums', render: (r) => r.handled ?? notApplicable },
    { id: 'standard', label: 'Standard', align: 'right', tdClassName: 'tabular-nums', render: standard },
    { id: 'client-paid', label: 'Paid by client', align: 'right', tdClassName: 'tabular-nums', render: (r) => (r.client_subsidized ? formatAllowance(r.client_subsidized) : dash) },
    { id: 'agency-paid', label: 'Paid by agency', align: 'right', tdClassName: 'tabular-nums', render: (r) => (r.agency_subsidized ? formatAllowance(r.agency_subsidized) : dash) },
    { id: 'total', label: 'Total paid', align: 'right', tdClassName: 'tabular-nums', render: totalPaid },
    // Client and City come last: at laptop width they slide under the pinned columns, not an amount (a cut ₱1,500 reads as ₱1,50).
    { id: 'client', label: 'Client', render: (r) => r.client_name ?? dash },
    { id: 'city', label: 'City', render: (r) => r.city ?? dash },
    { id: 'excess', label: 'Excess / lacking', align: 'right', card: 'chip', pinEnd: '6.5rem', tdClassName: 'tabular-nums', render: excess, cardRender: excessChip },
    {
      id: 'math', label: <span className="sr-only">Math</span>, card: 'mainAction', align: 'center', pinEnd: '8rem',
      render: (r) => (
        <Button
          type="button"
          variant="outline"
          size="sm"
          className={TAP_MD}
          aria-label={`Show math for ${r.full_name}`}
          onClick={() => {
            drawerFocus.captureTrigger()
            setOpenKey(keyOfRow(r))
          }}
        >
          Show math
        </Button>
      ),
    },
  ]

  const openRow = rows.find((r) => keyOfRow(r) === openKey)
  const openHeadcount = openRow ? headcountByDet[openRow.detachment_id] : null
  // The row has left the list: drop the key, or the drawer would open by itself when the row comes back.
  if (openKey !== null && !openHeadcount) setOpenKey(null)

  return (
    <>
      <ResponsiveTable
        columns={columns}
        rows={rows}
        rowKey={keyOfRow}
        cardVariant="list"
        page={page}
        rowPadClass={densityPadY(tableDensity, 'py-2')}
        emptyState={hasRows ? (
          <EmptyState
            kind="no-match"
            message="No supervisor assignments match these filters."
            onClearFilters={() => {
              flushPendingUrlDrafts() // a search still inside the debounce would otherwise be written after the clear, undoing it
              writeParams((sp) => {
                for (const key of ['q', 'client', 'city', 'position', 'page']) sp.delete(key)
                sp.set('nonzero', '0')
              })
            }}
          />
        ) : (
          <EmptyState kind="nothing-yet" message="No supervisor assignments on this date." />
        )}
      />

      {openRow && openHeadcount && (
        <AllowanceMathDrawer
          row={openRow}
          headcount={openHeadcount}
          tiers={tiers}
          asOf={headcountDate}
          onClose={() => setOpenKey(null)}
          triggerRef={drawerFocus.triggerRef}
        />
      )}
    </>
  )
}
