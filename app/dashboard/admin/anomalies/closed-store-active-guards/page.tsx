// app/dashboard/admin/anomalies/closed-store-active-guards/page.tsx
// Drill-down list: active-workforce guards still assigned to a detachment whose
// linked McDonald's store was closed in a quarterly import. The site they man no
// longer exists — these guards need reassignment or offboarding. Admins with
// deployment-edit can bulk-reassign them to an active detachment right here; the
// row name still deep-links to the employee profile.

import { redirect } from 'next/navigation'
import { requireAdmin } from '@/lib/auth'
import { requireSectionEdit } from '@/lib/admin-rbac/require'
import { createClient } from '@/lib/supabase/server'
import { getClosedStoresWithActiveGuards } from '@/lib/dashboard/closed-stores-active-guards'
import { STATUS_LABELS } from '@/lib/employees'
import type { EmployeeStatus } from '@/types/master-lists'
import type { AnomalyItem } from '@/lib/dashboard/anomalies/types'
import ClosedStoreReassignList, { type SiteGroup } from './ClosedStoreReassignList'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'

export const metadata = { title: 'Anomalies — Closed Store Active Guards' }


export const dynamic = 'force-dynamic'

export default async function Page({
  searchParams,
}: {
  searchParams?: Promise<{ page?: string; per_page?: string }>
}) {
  try {
    await requireAdmin()
  } catch {
    redirect('/dashboard/overview')
  }

  const sp = await searchParams
  const page = Math.max(1, parseInt(sp?.page ?? '1', 10) || 1)
  const perPage = Math.max(1, parseInt(sp?.per_page ?? '25', 10) || 25)

  const supabase = await createClient()
  const today = getRequestTodayPHT()

  const editGate = await requireSectionEdit('deployment')
  const canReassign = editGate.ok

  const rows = await getClosedStoresWithActiveGuards(supabase)

  const sorted = [...rows].sort((a, b) => {
    const d = (a.store_name ?? '').localeCompare(b.store_name ?? '')
    return d !== 0 ? d : (a.full_name ?? '').localeCompare(b.full_name ?? '')
  })

  const items: AnomalyItem[] = sorted.map((r) => {
    const statusLabel = STATUS_LABELS[r.status as EmployeeStatus] ?? r.status
    const detail = `${r.store_name || r.detachment_name || 'Closed store'} (closed) · ${statusLabel}`
    return {
      id: r.id,
      name: r.full_name || '(no name)',
      href: `/dashboard/admin/human-resources/employees/${r.id}/edit`,
      subText: r.guard_code ? `${detail} · ${r.guard_code}` : detail,
      severity: 'warn',
    }
  })

  // Per-site groups for "select all from a site" (preserve sorted order).
  const groupMap = new Map<string, SiteGroup>()
  for (const r of sorted) {
    const key = r.detachment_id
    if (!groupMap.has(key)) groupMap.set(key, { detId: key, name: r.store_name || r.detachment_name || 'Closed store', ids: [] })
    groupMap.get(key)!.ids.push(r.id)
  }
  const groups = [...groupMap.values()]

  return (
    <ClosedStoreReassignList
      title="Guards on closed stores"
      subtitle={`${items.length} guard${items.length === 1 ? '' : 's'} to reassign or offboard`}
      items={items}
      filename={`guards-on-closed-stores-${today}.csv`}
      page={page}
      perPage={perPage}
      groups={groups}
      canReassign={canReassign}
    />
  )
}
