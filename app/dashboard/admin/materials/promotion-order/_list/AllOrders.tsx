'use client'

// The "All orders" tab: every saved order, one section per state, paged on the server.
import Link from 'next/link'
import { usePathname } from 'next/navigation'
import { PhtDate } from '@/components/datetime/PhtDate'
import QueuePageShell from '@/components/admin/queue-page/QueuePageShell'
import type { ColumnDef, QueuePageConfig, SectionPayload } from '@/components/admin/queue-page/types'
import { orderName, OrderStateChip, signedText } from '@/components/promotion-order/OrderStatusChip'
import { Input } from '@/components/ui/input'
import { promotionOrderPaths } from '@/lib/promotion-order/paths'
import type { OrderState } from '@/lib/promotion-order/types'
import { TAP_MD } from '@/lib/ui/tap-target'
import { useUrlParams } from '@/lib/use-url-params'
import { cn } from '@/lib/utils'
import { ORDER_SECTIONS, type AllOrdersRow } from './order-sections'

const NO_TRANSITIONS = {
  allowedTransitions: {},
  transitionsRequiringReason: new Set<string>(),
  transitionsWithOptionalReason: new Set<string>(),
  onTransition: async () => ({ ok: false as const, error: 'No changes are made from this list.' }),
}

const orderLink = (row: AllOrdersRow) => (
  <Link href={promotionOrderPaths.order(row.id)} className={cn(TAP_MD, 'inline-flex items-center font-medium text-link underline')}>
    {orderName(row)}
  </Link>
)
const officersText = (row: AllOrdersRow) => (row.signatures > 0 ? signedText(row.signed, row.signatures, row.state) : '—')

const columns: ColumnDef<AllOrdersRow>[] = [
  { id: 'order', label: 'Order', render: orderLink },
  { id: 'date', label: 'Order date', render: (r) => <PhtDate ymd={r.orderDate} /> },
  { id: 'sites', label: 'Detachments', render: (r) => r.sites.join(', '), className: 'break-words' },
  { id: 'status', label: 'Status', render: (r) => <OrderStateChip state={r.state} /> },
  { id: 'signed', label: 'Officers', render: officersText },
]

export default function AllOrders({ sections, q, state, from, to }: {
  sections: SectionPayload<AllOrdersRow>[]
  q: string
  state: OrderState | null
  from: string
  to: string
}) {
  const { writeParams } = useUrlParams()
  const pathname = usePathname()

  // Any change of a filter starts every section at its first page again.
  const push = (key: string, value: string | null) =>
    writeParams((sp) => {
      if (value) sp.set(key, value)
      else sp.delete(key)
      for (const t of ORDER_SECTIONS) sp.delete(`${t.id}_page`)
    })

  const dateBox = (key: 'from' | 'to', label: string, value: string) => (
    <label className="flex items-center gap-1 text-sm">
      {label}
      <Input type="date" value={value} onChange={(e) => push(key, e.target.value || null)} className={cn(TAP_MD, 'w-auto')} />
    </label>
  )

  const config: QueuePageConfig<AllOrdersRow> = {
    title: 'All orders',
    titleAs: 'h2',
    statusTaxonomy: ORDER_SECTIONS,
    ...NO_TRANSITIONS,
    columns,
    mobileFields: {
      primary: orderLink,
      secondary: (r) => <><PhtDate ymd={r.orderDate} /> · {r.sites.join(', ')}</>,
      footer: (r) => <div className="flex flex-wrap items-center gap-2"><OrderStateChip state={r.state} /><span className="text-xs">{officersText(r)}</span></div>,
    },
    storageKey: 'promotion-orders-all',
    filterConfig: {
      search: { placeholder: 'Search order number or detachment', defaultValue: q },
      typePills: ORDER_SECTIONS.map((t) => ({ id: t.id, label: t.label })),
      extraSlots: <div className="flex flex-wrap items-center gap-2">{dateBox('from', 'From', from)}{dateBox('to', 'To', to)}</div>,
    },
  }

  return (
    <QueuePageShell
      config={config}
      sections={sections}
      getRowId={(r) => r.id}
      getRowKind={(r) => r.state}
      clearFiltersHref={`${pathname}?tab=orders`}
      searchValue={q}
      activePillId={state}
      detachmentId={null}
      onSearchCommit={(v) => push('q', v || null)}
      onPillCommit={(v) => push('state', v)}
      onDetachmentCommit={() => {}}
      onPerPageCommit={(n) => push('per_page', String(n))}
    />
  )
}
