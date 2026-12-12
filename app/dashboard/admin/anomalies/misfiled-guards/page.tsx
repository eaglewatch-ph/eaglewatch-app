// app/dashboard/admin/anomalies/misfiled-guards/page.tsx
// Drill-down list: active guards whose sound-offs consistently land on a store
// OTHER than their home assignment. Their duty is invisible to whoever monitors
// that store's home roster until reassigned. Admins with deployment-edit can
// reassign each guard's home to the store they actually cover (Assignment
// Order) right here; the row name still deep-links to the employee profile.

import { redirect } from 'next/navigation'
import { requireAdmin } from '@/lib/auth'
import { requireSectionEdit } from '@/lib/admin-rbac/require'
import { createClient } from '@/lib/supabase/server'
import { getMisfiledGuards } from '@/lib/dashboard/misfiled-guards'
import MisfiledReassignList, { type MisfiledRow } from './MisfiledReassignList'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'

export const metadata = { title: 'Anomalies — Misfiled Guards' }


export const dynamic = 'force-dynamic'

export default async function Page({
  searchParams,
}: {
  searchParams?: Promise<{ per_page?: string }>
}) {
  try {
    await requireAdmin()
  } catch {
    redirect('/dashboard/overview')
  }

  const sp = await searchParams
  const perPage = Math.max(1, parseInt(sp?.per_page ?? '25', 10) || 25)

  const supabase = await createClient()
  const today = getRequestTodayPHT()

  const editGate = await requireSectionEdit('deployment')
  const canReassign = editGate.ok

  const rows = await getMisfiledGuards(supabase)

  const listRows: MisfiledRow[] = rows.map((r) => {
    const clientRelation: MisfiledRow['clientRelation'] =
      r.home_client_id && r.actual_client_id
        ? r.home_client_id === r.actual_client_id
          ? 'same'
          : 'cross'
        : 'unknown'
    return {
      id: r.id,
      name: r.full_name || '(no name)',
      guardCode: r.guard_code ?? '',
      homeName: r.home_name ?? 'None',
      actualName: r.actual_name ?? 'another store',
      recentSoundoffs: r.recent_soundoffs,
      lastFiled: r.last_filed ?? '',
      clientRelation,
      homeClient: r.home_client_name ?? '',
      actualClient: r.actual_client_name ?? '',
      moveType: clientRelation === 'same' ? 'Same client' : clientRelation === 'cross' ? 'Cross-client' : '',
      href: `/dashboard/admin/human-resources/employees/${r.id}/edit`,
    }
  })

  return (
    <MisfiledReassignList
      title="Guards filing at the wrong store"
      subtitle={`${listRows.length} guard${listRows.length === 1 ? '' : 's'} whose home ≠ where they actually file`}
      rows={listRows}
      filename={`misfiled-guards-${today}.csv`}
      perPage={perPage}
      canReassign={canReassign}
    />
  )
}
