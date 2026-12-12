// app/dashboard/admin/anomalies/duplicate-stores/page.tsx
// Drill-down: same-client look-alike store pairs, both active, with each side's
// activity so an admin can judge at a glance — then merge by hand or mark the
// pair "Not a duplicate" (Clients edit). Spec: docs/superpowers/specs/2026-10-08-dup-store-anomaly-design.md
import { redirect } from 'next/navigation'
import { requireAdmin } from '@/lib/auth'
import { requireSectionEdit } from '@/lib/admin-rbac/require'
import { createClient } from '@/lib/supabase/server'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import { loadDuplicateStores } from '@/lib/dashboard/duplicate-stores'
import DuplicatePairsList from './DuplicatePairsList'
import { pairRow, dismissedRow } from './pair-text'

export const metadata = { title: 'Anomalies — Possible Duplicate Stores' }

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
  const canDismiss = (await requireSectionEdit('clients')).ok

  const { open, dismissed, activity } = await loadDuplicateStores(supabase, { today, withActivity: true })

  return (
    <DuplicatePairsList
      title="Possible duplicate stores"
      subtitle={`${open.length} pair${open.length === 1 ? '' : 's'} to check — same client, look-alike names, both active. Merge by hand or mark Not a duplicate.`}
      rows={open.map((p) => pairRow(p, activity))}
      dismissed={dismissed.map((p) => dismissedRow(p, activity))}
      filename={`possible-duplicate-stores-${today}.csv`}
      page={page}
      perPage={perPage}
      canDismiss={canDismiss}
    />
  )
}
