// app/dashboard/admin/ops/orphan-sa/page.tsx
// Full paginated list of sa_store_assignments rows whose store has no
// detachment link. These can't be auto-mirrored from
// detachment_supervisors (per CLAUDE.md invariant #11) so the store's
// detachment link needs to be set manually.
import { requireAdmin } from '@/lib/auth'
import { createClient } from '@/lib/supabase/server'
import { OpsTablePage, type OpsTableColumn } from '../_OpsTablePage'

export const metadata = { title: 'Ops — Orphan SAs' }


export const dynamic = 'force-dynamic'

const PAGE_SIZE = 50

type Row = {
  id: string
  storeId: string | null
  storeName: string
  saName: string
  saCode: string | null
}

export default async function Page({
  searchParams,
}: {
  searchParams?: Promise<{ page?: string }>
}) {
  await requireAdmin()
  const supabase = await createClient()
  const sp = (await searchParams) ?? {}
  const page = Math.max(1, parseInt(sp.page ?? '1', 10) || 1)

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data, error } = await (supabase as any)
    .from('sa_store_assignments')
    .select(`id,
      stores!inner(id, name, detachment_id),
      employees!sa_id(full_name, guard_code)`)
    .is('stores.detachment_id', null)
    .limit(2000)
  if (error) throw new Error(error.message)

  type SaRow = {
    id: string
    stores: { id: string; name: string | null; detachment_id: string | null } | null
    employees: { full_name: string | null; guard_code: string | null } | null
  }
  const all: Row[] = ((data ?? []) as SaRow[]).map(r => ({
    id: r.id,
    storeId: r.stores?.id ?? null,
    storeName: r.stores?.name ?? '(unnamed store)',
    saName: r.employees?.full_name ?? '(no SA)',
    saCode: r.employees?.guard_code ?? null,
  }))

  const totalCount = all.length
  const pageRows = all.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE)

  const columns: OpsTableColumn<Row>[] = [
    { header: 'Store', cell: r => <span className="font-medium text-gray-900">{r.storeName}</span> },
    { header: 'Assigned SA', cell: r => r.saName },
    {
      header: 'Guard #',
      align: 'right',
      cell: r => r.saCode ? <span className="font-mono text-[11px] tabular-nums">{r.saCode}</span> : '—',
    },
  ]

  return (
    <OpsTablePage
      title="Orphan SA assignments"
      helper="sa_store_assignments rows whose store has no detachment link. The auto-mirror from detachment_supervisors keys on detachment_id, so these orphans can't be reconciled until the store's detachment is set."
      totalCount={totalCount}
      page={page}
      pageSize={PAGE_SIZE}
      rows={pageRows}
      columns={columns}
      rowAction={r => ({
        href: r.storeId
          ? `/dashboard/admin/master-lists/stores/${r.storeId}`
          : '/dashboard/admin/clients/detachments',
        label: 'Open store',
      })}
      emptyMessage="No orphan SA assignments — every store has a detachment link."
      basePath="/dashboard/admin/ops/orphan-sa"
    />
  )
}
