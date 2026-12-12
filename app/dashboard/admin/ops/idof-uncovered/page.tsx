// app/dashboard/admin/ops/idof-uncovered/page.tsx
// Full paginated list of active detachments whose IDOF ledger doesn't
// cover today (PHT). Drill-in from the Tier 7 ops pill.
import { requireAdmin } from '@/lib/auth'
import { createClient } from '@/lib/supabase/server'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { DETACHMENT_ACTIVE_STATUSES } from '@/lib/detachment-statuses'
import { OpsTablePage, type OpsTableColumn } from '../_OpsTablePage'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'

export const metadata = { title: 'Ops — IDOF Uncovered' }


export const dynamic = 'force-dynamic'

const PAGE_SIZE = 50

type Row = {
  id: string
  name: string
  clientName: string
  status: string
}

export default async function Page({
  searchParams,
}: {
  searchParams?: Promise<{ page?: string }>
}) {
  await requireAdmin()
  const supabase = await createClient()
  const today = getRequestTodayPHT()
  const sp = (await searchParams) ?? {}
  const page = Math.max(1, parseInt(sp.page ?? '1', 10) || 1)

  type Det = { id: string; name: string; status: string; clients: { name: string } | null }
  type Idof = { detachment_id: string | null }
  const [detsResult, idofRows] = await Promise.all([
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (supabase as any).from('detachments')
      .select('id, name, status, client_id, clients!client_id(name)')
      .in('status', [...DETACHMENT_ACTIVE_STATUSES])
      .order('name'),
    // fetchAllRows pages past the 1000-row cap so the covered-today set is
    // complete for the set-diff below.
    fetchAllRows<Idof>(() => (supabase as any).from('idof_entries')
      .select('detachment_id')
      .lte('start_date', today)
      .or(`end_date.is.null,end_date.gte.${today}`)
      .order('id')),
  ])
  if (detsResult.error) throw new Error(detsResult.error.message)

  const covered = new Set<string>()
  for (const r of idofRows) {
    if (r.detachment_id) covered.add(r.detachment_id)
  }
  const all: Row[] = ((detsResult.data ?? []) as Det[])
    .filter(d => !covered.has(d.id))
    .map(d => ({
      id: d.id,
      name: d.name,
      clientName: d.clients?.name ?? '—',
      status: d.status,
    }))

  const totalCount = all.length
  const pageRows = all.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE)

  const columns: OpsTableColumn<Row>[] = [
    { header: 'Detachment', cell: r => <span className="font-medium text-gray-900">{r.name}</span> },
    { header: 'Client', cell: r => r.clientName },
    {
      header: 'Status',
      cell: r => (
        <span className="text-[10px] uppercase font-semibold bg-gray-100 text-gray-700 px-1.5 py-px rounded">
          {r.status}
        </span>
      ),
    },
  ]

  return (
    <OpsTablePage
      title="Detachments without IDOF coverage today"
      helper="Active detachments whose IDOF ledger has no entry that covers today (PHT). Add an IDOF entry to bring them into compliance."
      totalCount={totalCount}
      page={page}
      pageSize={PAGE_SIZE}
      rows={pageRows}
      columns={columns}
      rowAction={r => ({
        href: `/dashboard/admin/clients/detachments/${r.id}`,
        label: 'Open detachment',
      })}
      emptyMessage="Every active detachment has IDOF coverage today."
      basePath="/dashboard/admin/ops/idof-uncovered"
    />
  )
}
