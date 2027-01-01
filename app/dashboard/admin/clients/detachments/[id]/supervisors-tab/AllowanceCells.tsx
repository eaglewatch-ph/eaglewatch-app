'use client'

// Guards handled, standard and recorded allowance of one person, for the table and the phone card.

import Link from 'next/link'
import type { ComputedSupervisorRow } from '@/lib/allowance/compute'
import { formatAllowance } from '@/lib/allowance/format'
import { StatusChip } from '@/components/ui/status-chip'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import DerivedCell from './DerivedCell'
import { SA, amountsText, isSupport, rowChip, type PersonRow } from './supervisor-rows'

const Dash = () => <span className="text-muted-foreground">—</span>

function handledTooltip(row: ComputedSupervisorRow): string {
  // A summary; the full sibling arithmetic is in compute-pure.ts and the drawer.
  const pooled = row.pool?.kind === 'main-pooled'
  if (row.position === 'Detachment Commander') {
    return pooled
      ? `Pooled headcount (this detachment + its sub-detachments) − 1 (self) − distinct on-DAR supervisors in the pool = ${row.handled}`
      : `Total headcount − 1 (self) − on-DAR siblings = ${row.handled}`
  }
  const shiftLabel = row.shift === 'DS' ? 'DS count' : row.shift === 'NS' ? 'NS count' : 'shift count'
  return pooled
    ? `${shiftLabel} (pooled) − 1 (self) − same-shift supervisors in the pool = ${row.handled}`
    : `${shiftLabel} − 1 (self) − same-shift supervisors = ${row.handled}`
}

export function HandledCell({ row, onWhy }: { row: PersonRow; onWhy: (employeeId: string) => void }) {
  const c = row.computed
  if (row.position === SA || !c || c.pool?.kind === 'counted-on-main') return <Dash />
  if (isSupport(row.position)) return <>Fixed post</>
  if (c.handled === null) return <Dash />
  if (c.handled < 0) {
    return <DerivedCell display={<Dash />} tooltip="Shift not set — headcount can't be scoped." onClickDrawer={() => onWhy(row.id)} />
  }
  return <DerivedCell display={c.handled} tooltip={handledTooltip(c)} onClickDrawer={() => onWhy(row.id)} />
}

export function StandardCell({ row, onWhy }: { row: PersonRow; onWhy: (employeeId: string) => void }) {
  const c = row.computed
  if (!c) return <Dash />
  if (c.pool?.kind === 'counted-on-main') {
    return (
      <Link href={`/dashboard/admin/clients/detachments/${c.pool.mainId}?tab=supervisors`} className={cn(TAP_MD, 'inline-flex items-center text-link hover:underline')}>
        Counted on {c.pool.mainName}
      </Link>
    )
  }
  if (row.position === SA) return <Dash />
  if (isSupport(row.position)) {
    if (!c.standard) return <span className="text-muted-foreground">No rate set</span>
    return (
      <>
        {formatAllowance(c.standard)}
        <span className="block text-xs text-muted-foreground">{c.standard_override ? 'Set for this site' : 'default rate'}</span>
      </>
    )
  }
  if (row.position === 'Supervisor Reliever') return <>Pro-rated</>
  if (c.standard === null) return <Dash />
  return (
    <DerivedCell
      display={<span className="text-link">{formatAllowance(c.standard)}</span>}
      tooltip={`tier-derived → ${formatAllowance(c.standard)}`}
      onClickDrawer={() => onWhy(row.id)}
    />
  )
}

export function RecordedCell({ row }: { row: PersonRow }) {
  const c = row.computed
  // With nothing computed there is nothing to judge the amounts against; they are still shown.
  if (!c) return <>{amountsText(row.stored?.client_subsidized ?? null, row.stored?.agency_subsidized ?? null, false) || <Dash />}</>
  if (c.pool?.kind === 'counted-on-main') {
    return (
      <span title={`Added to ${c.pool.mainName}'s Actual (pool)`}>
        {c.pool.own_total_actual !== null ? formatAllowance(String(c.pool.own_total_actual)) : <Dash />}
      </span>
    )
  }
  const chip = rowChip(row)
  const amounts = amountsText(c.client_subsidized, c.agency_subsidized, c.excess_lacking !== null && c.excess_lacking < 0)
  const pooled = c.pool?.kind === 'main-pooled' && c.pool.included_total > 0 ? c.pool : null
  if (c.total_actual === null && !chip) return <Dash />
  return (
    <>
      <span className="inline-flex flex-wrap items-center justify-end gap-1">
        {c.total_actual !== null && formatAllowance(String(c.total_actual))}
        {chip && <StatusChip tone={chip.tone} icon="attention" className="whitespace-nowrap">{chip.text}</StatusChip>}
      </span>
      {amounts && <span className="block text-xs text-muted-foreground">{amounts}</span>}
      {pooled && (
        <span className="block text-xs text-muted-foreground">
          {`Actual (pool) · includes ${formatAllowance(String(pooled.included_total))} recorded on ${pooled.included.map((i) => i.name).join(', ')}`}
        </span>
      )}
    </>
  )
}
