// app/dashboard/admin/anomalies/guards-terminated-detachment/page.tsx
// Drill-down list: active-workforce guards still assigned to a terminated
// detachment. Their sound-offs land on a store the DMC grid no longer shows, so
// coverage/manhours leak until reassigned. Admins with deployment-edit can
// bulk-reassign them to an active detachment (Assignment Order) right here; the
// row name still deep-links to the employee profile.

import { redirect } from 'next/navigation'
import { requireAdmin } from '@/lib/auth'
import { requireSectionEdit } from '@/lib/admin-rbac/require'
import { createClient } from '@/lib/supabase/server'
import { getGuardsOnTerminatedDetachments } from '@/lib/dashboard/guards-on-terminated-detachments'
import { STATUS_LABELS } from '@/lib/employees'
import type { EmployeeStatus } from '@/types/master-lists'
import type { AnomalyItem } from '@/lib/dashboard/anomalies/types'
import TerminatedReassignList, { type SiteGroup } from './TerminatedReassignList'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'

export const metadata = { title: 'Anomalies — Guards Terminated Detachment' }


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

  const rows = await getGuardsOnTerminatedDetachments(supabase)

  // Sort by terminated detachment, then name — clusters sit together.
  const sorted = [...rows].sort((a, b) => {
    const d = (a.detachment_name ?? '').localeCompare(b.detachment_name ?? '')
    return d !== 0 ? d : (a.full_name ?? '').localeCompare(b.full_name ?? '')
  })

  const items: AnomalyItem[] = sorted.map((r) => {
    const statusLabel = STATUS_LABELS[r.status as EmployeeStatus] ?? r.status
    const detail = `${r.detachment_name ?? 'Terminated detachment'} (terminated) · ${statusLabel}`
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
    if (!groupMap.has(key)) groupMap.set(key, { detId: key, name: r.detachment_name ?? 'Terminated detachment', ids: [] })
    groupMap.get(key)!.ids.push(r.id)
  }
  const groups = [...groupMap.values()]

  return (
    <TerminatedReassignList
      title="Guards on terminated detachments"
      subtitle={`${items.length} guard${items.length === 1 ? '' : 's'} to reassign`}
      items={items}
      filename={`guards-on-terminated-detachments-${today}.csv`}
      page={page}
      perPage={perPage}
      groups={groups}
      canReassign={canReassign}
    />
  )
}
