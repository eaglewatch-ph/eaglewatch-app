// app/dashboard/admin/audit-log/dtr-confirmations/pending/pending-columns.tsx
//
// Columns + mobile card fields for the DTR pending drill. Row navigation is
// Link-columns (the shell has no whole-row href) — Site → detachment profile,
// trailing column → the site's DMC (where confirming actually happens; that
// route is behind the `manhour-dmc` classification, which is why it is a
// per-row OFFER here rather than where the dashboard card lands people).
import Link from 'next/link'
import type { ColumnDef, MobileFieldsConfig } from '@/components/admin/queue-page/types'
import { PhtDate } from '@/components/datetime/PhtDate'
import type { PendingDrillRow } from './pending-config'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'

// Same per-site thresholds as the dashboard card's rightSeverity.
const cellTone = (n: number) =>
  n >= 20 ? 'text-red-700 font-semibold' : n >= 10 ? 'text-amber-700 font-medium' : 'text-gray-700'

function UnassignedChip() {
  return (
    <span className="inline-flex items-center rounded-full bg-amber-100 px-2 py-0.5 text-xs font-medium text-amber-800">
      Unassigned
    </span>
  )
}

function Accountable({ row }: { row: PendingDrillRow }) {
  if (!row.accountable) return <UnassignedChip />
  return (
    <span className="text-sm text-gray-900">
      {row.accountable}
      <span className="text-gray-500"> · {row.accountablePosition}</span>
    </span>
  )
}

function OldestPending({ row }: { row: PendingDrillRow }) {
  return (
    <span className="text-sm text-gray-700 whitespace-nowrap">
      <PhtDate ymd={row.oldestWorkDate} />
      <span className="ml-1 text-xs text-gray-500 tabular-nums">({row.daysPending}d)</span>
    </span>
  )
}

function DmcLink({ id }: { id: string }) {
  // Used both in the desktop 'dmc' column (bare <td>, not a flex parent) and
  // the mobile card's flex footer — md:inline keeps the desktop <td> byte-
  // identical (the footer never renders above md, so it's inert there).
  return (
    <Link
      href={`/dashboard/admin/manhour/dmc?det=${id}`}
      className={cn(TAP_MD, 'inline-flex items-center md:inline text-xs text-blue-600 hover:underline whitespace-nowrap')}
    >
      Open DMC →
    </Link>
  )
}

export const pendingColumns: ColumnDef<PendingDrillRow>[] = [
  {
    id: 'site',
    label: 'Site',
    nonHideable: true,
    sortable: { key: 'site', kind: 'text' },
    // `TAP_MD` is INERT here, the same way `DmcLink` above is: this drill sets
    // neither `mobileViewToggle` nor `desktopCardView`, so QueuePageShell pins
    // `viewMode` to 'card' and never lets a phone into the table half — the
    // shell renders that half `hidden` below `md` and `md:block` above it, where
    // the constant reverts. Constant rather than a desktop-only opt-out marker;
    // that claim has shipped FALSE five times (#1086). The `md:inline` keeps
    // the desktop `<td>` byte-identical, and if a phone is ever let into this
    // table it is 44px that day.
    render: (r) => (
      <Link
        href={`/dashboard/admin/clients/detachments/${r.id}`}
        className={cn(TAP_MD, 'inline-flex items-center md:inline text-sm font-medium text-gray-900 hover:text-blue-600 hover:underline')}
      >
        {r.name}
      </Link>
    ),
  },
  {
    id: 'client',
    label: 'Client',
    sortable: { key: 'client', kind: 'text' },
    render: (r) => <span className="text-sm text-gray-700">{r.clientName ?? '—'}</span>,
  },
  {
    id: 'area',
    label: 'Area',
    sortable: { key: 'area', kind: 'text' },
    render: (r) => <span className="text-sm text-gray-700">{r.area ?? '—'}</span>,
  },
  {
    id: 'accountable',
    label: 'Accountable',
    sortable: { key: 'accountable', kind: 'text' },
    render: (r) => <Accountable row={r} />,
  },
  {
    id: 'cells',
    label: 'Pending cells',
    thClassName: 'text-right',
    className: 'text-right',
    sortable: { key: 'cells', kind: 'number' },
    render: (r) => (
      <span className={`text-sm tabular-nums ${cellTone(r.pendingCells)}`}>
        {r.pendingCells.toLocaleString()}
      </span>
    ),
  },
  {
    id: 'oldest',
    label: 'Oldest pending',
    sortable: { key: 'oldest', kind: 'date' },
    render: (r) => <OldestPending row={r} />,
  },
  {
    id: 'dmc',
    label: '',
    nonHideable: true,
    render: (r) => <DmcLink id={r.id} />,
  },
]

export const pendingMobileFields: MobileFieldsConfig<PendingDrillRow> = {
  primary: (r) => (
    <Link href={`/dashboard/admin/clients/detachments/${r.id}`} className={cn(TAP_MD, 'inline-flex items-center md:inline font-medium text-gray-900')}>
      {r.name}
    </Link>
  ),
  secondary: (r) => [r.clientName, r.area].filter(Boolean).join(' · ') || '—',
  body: (r) => (
    <div className="space-y-0.5 text-xs text-gray-600">
      <div><Accountable row={r} /></div>
      <div>Oldest: <OldestPending row={r} /></div>
    </div>
  ),
  footer: (r) => (
    <div className="flex w-full items-center justify-between">
      <span className={`text-sm tabular-nums ${cellTone(r.pendingCells)}`}>
        {r.pendingCells.toLocaleString()} {r.pendingCells === 1 ? 'cell' : 'cells'}
      </span>
      <DmcLink id={r.id} />
    </div>
  ),
}
