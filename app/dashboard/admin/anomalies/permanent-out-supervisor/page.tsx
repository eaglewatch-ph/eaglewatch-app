// app/dashboard/admin/anomalies/permanent-out-supervisor/page.tsx
// Drill-down list: `detachment_supervisors` rows pointing at permanently-out
// employees (deceased / dismissed / resigned / backout / awol_permanent). These
// keep a person who no longer works there on the detachment's Promotion Order
// sheet, and the detachment UI hides permanent-out rows so they can't be removed
// there. Admins with deployment-edit can clear each stale row (per-row or bulk)
// right here — the only place they can be removed. Normally empty: the
// trg_clear_supervisor_assignment_on_permanent_out trigger clears them on status
// flip; this is a backstop for trigger-bypassing bulk imports / direct writes.

import { redirect } from 'next/navigation'
import { requireAdmin } from '@/lib/auth'
import { requireSectionEdit } from '@/lib/admin-rbac/require'
import { createClient } from '@/lib/supabase/server'
import { permanentOutSupervisorRule } from '@/lib/dashboard/anomalies/rules/permanent-out-supervisor'
import ClearAssignmentList from './ClearAssignmentList'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'

export const metadata = { title: 'Anomalies — Permanent Out Supervisor' }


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
  const canClear = editGate.ok

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const result = await permanentOutSupervisorRule.compute({ supabase: supabase as any, today })

  return (
    <ClearAssignmentList
      title={result.label}
      subtitle={`${result.count} stale assignment${result.count === 1 ? '' : 's'}`}
      items={result.items}
      filename={`permanent-out-supervisor-assignments-${today}.csv`}
      page={page}
      perPage={perPage}
      canClear={canClear}
    />
  )
}
