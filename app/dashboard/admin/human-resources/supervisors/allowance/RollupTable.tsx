'use client'

// The By client roll-up: a table from `md`, one ListCard per client below it. The last row adds up the clients shown.

import ParamLink from '@/components/admin/list/ParamLink'
import ResponsiveTable, { type RTColumn } from '@/components/cards/responsive-table'
import { EmptyState } from '@/components/ui/empty-state'
import { StatusChip } from '@/components/ui/status-chip'
import { excessText, formatAllowance } from '@/lib/allowance/format'
import type { ClientRollup } from '@/lib/allowance/review-filters'
import { TAP_MD } from '@/lib/ui/tap-target'
import { useUrlParams } from '@/lib/use-url-params'
import { cn } from '@/lib/utils'

type Row = ClientRollup & { isTotal?: boolean }

const SUMMED = ['detachment_count', 'supervisor_count', 'total_client', 'total_agency', 'total_actual', 'total_standard', 'total_excess'] as const

function totalOf(clients: ClientRollup[]): Row {
  const total: Row = {
    isTotal: true, client_id: null, client_name: 'Total of the clients shown',
    detachment_count: 0, supervisor_count: 0, total_client: 0, total_agency: 0, total_actual: 0, total_standard: 0, total_excess: 0,
  }
  for (const c of clients) for (const key of SUMMED) total[key] += c[key]
  return total
}

const money = (n: number) => formatAllowance(String(n))

function clientName(r: Row) {
  const id = r.client_id
  if (!id) return <span className={cn(!r.isTotal && 'text-muted-foreground')}>{r.client_name}</span>
  return (
    <ParamLink
      mutate={(sp) => {
        // The list it opens keeps As of, city and position, so it adds up to the row.
        sp.set('view', 'allowance')
        sp.set('client', id)
        sp.set('nonzero', '0')
        for (const key of ['tab', 'page', 'q']) sp.delete(key)
      }}
      scroll
      className={cn(TAP_MD, 'inline-flex items-center break-words text-link hover:underline')}
    >
      {r.client_name}
    </ParamLink>
  )
}

// A zero sum is not "Matches standard": nothing may have been graded, or one person's excess may cancel another's lack.
const excessSum = (n: number) => (n === 0 ? money(0) : excessText(n))
const excessTone = (n: number) => (n < 0 ? 'danger' : n > 0 ? 'success' : 'neutral')

function number(id: string, label: string, value: (r: Row) => React.ReactNode): RTColumn<Row> {
  return { id, label, align: 'right', tdClassName: 'tabular-nums', render: value }
}

const columns: RTColumn<Row>[] = [
  { id: 'client', label: 'Client', card: 'name', thClassName: 'min-w-44', render: clientName },
  number('detachments', 'Detachments', (r) => r.detachment_count),
  number('supervisors', 'Supervisors', (r) => r.supervisor_count),
  number('client-paid', 'Paid by client', (r) => money(r.total_client)),
  number('agency-paid', 'Paid by agency', (r) => money(r.total_agency)),
  number('total', 'Total paid', (r) => money(r.total_actual)),
  number('standard', 'Standard', (r) => money(r.total_standard)),
  {
    ...number('excess', 'Excess / lacking', (r) => (
      <span className={cn(r.total_excess < 0 && 'font-semibold text-danger-fg', r.total_excess > 0 && 'font-semibold text-success-fg')}>
        {excessSum(r.total_excess)}
      </span>
    )),
    card: 'chip',
    cardRender: (r) => <StatusChip tone={excessTone(r.total_excess)}>{r.total_excess === 0 ? 'Excess / lacking ₱0' : excessText(r.total_excess)}</StatusChip>,
  },
]

export default function RollupTable({ clients, hasRows }: { clients: ClientRollup[]; hasRows: boolean }) {
  const { writeParams } = useUrlParams()
  return (
    <ResponsiveTable
      columns={columns}
      rows={clients.length > 0 ? [...(clients as Row[]), totalOf(clients)] : []}
      rowKey={(r) => (r.isTotal ? '__total__' : r.client_id ?? '__unassigned__')}
      rowClassName={(r) => (r.isTotal ? 'bg-muted font-semibold' : '')}
      cardVariant="list"
      emptyState={hasRows ? (
        <EmptyState
          kind="no-match"
          message="No clients match these filters."
          onClearFilters={() => writeParams((sp) => {
            for (const key of ['q', 'client', 'city', 'position', 'page']) sp.delete(key)
            sp.set('nonzero', '0')
          })}
        />
      ) : (
        <EmptyState kind="nothing-yet" message="No supervisor assignments on this date." />
      )}
    />
  )
}
