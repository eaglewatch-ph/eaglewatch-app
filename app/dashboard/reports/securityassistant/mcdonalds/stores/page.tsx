import { redirect } from 'next/navigation'
import Link from 'next/link'
import { createClient } from '@/lib/supabase/server'
import { getAuthUser } from '@/lib/auth'
import { isAdminRole, activeRolesOf } from '@/lib/roles'
import McDonaldsTabBar from '@/components/nav/McDonaldsTabBar'
import McdoStoresClient from './McdoStoresClient'
import { createAdminClient } from '@/lib/supabase/admin'
import type { McdoStore } from './types'
import { resolveDerivedForDetachments } from '@/lib/mcdo-stores/derived'
import { getReconCounts } from '@/lib/mcdo-stores/reconcile-data'
import { requireSectionViewPage } from '@/lib/admin-rbac/require'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'

export const metadata = { title: "McDonald's Stores" }


export const revalidate = 0

export default async function McdoStoresPage() {
  await requireSectionViewPage('reports-sa')
  const supabase = await createClient()
  const user = await getAuthUser()
  if (!user) redirect('/login')

  const { data: profile } = await supabase
    .from('profiles').select('roles, status').eq('id', user.id).single<{ roles: string[]; status: string }>()
  const roles = activeRolesOf(profile)
  const isAdmin = isAdminRole(roles)
  const isSupervisor = roles.includes('supervisor')
  const isSa = roles.includes('sa')
  if (!isAdmin && !isSupervisor && !isSa) redirect('/dashboard')
  // SAs get read-only access by design; only admins/supervisors may edit.
  // updateMcdoStore re-checks the same predicate — never trust this flag alone.
  const canEdit = isAdmin || isSupervisor

  // Store contacts are read by the server, after the section gate and the role check above.
  // All stores, paged (the table passes PostgREST's 1,000-row cap; `id` is the unique tiebreak fetchAllRows
  // appends after this order). A failed read throws to the reports error boundary: never an empty directory.
  const baseRows = await fetchAllRows<Omit<McdoStore, 'detachment_name' | 'sa_name'>>(
    () => (createAdminClient() as any)
      .from('mcdo_stores')
      .select('id, store_code, store_name, region, pc, agency, om_name, om_phone, om_email, oc_name, oc_phone, oc_email, rgm_name, rgm_contact, rgm_email, source_quarter, manually_edited, edited_at, closed_at, detachment_id')
      .order('region', { ascending: true, nullsFirst: false })
      .order('pc', { ascending: true, nullsFirst: false })
      .order('store_name', { ascending: true }),
  )
  const derived = await resolveDerivedForDetachments(
    supabase,
    baseRows.map((r) => r.detachment_id),
  )
  const rows: McdoStore[] = baseRows.map((r) => ({
    ...r,
    detachment_name: r.detachment_id ? (derived.get(r.detachment_id)?.detachment_name ?? null) : null,
    sa_name: r.detachment_id ? (derived.get(r.detachment_id)?.sa_name ?? null) : null,
  }))
  const sourceQuarter = rows.find((r) => r.source_quarter)?.source_quarter ?? null

  let lastImport: { byName: string; committedAt: string } | null = null
  if (isAdmin) {
    const admin = createAdminClient()
    const { data: imp } = await (admin as any)
      .from('mcdo_store_imports')
      .select('imported_by, committed_at')
      .eq('status', 'committed')
      .order('committed_at', { ascending: false })
      .limit(1)
      .maybeSingle()
    if (imp?.committed_at) {
      let byName = 'Unknown'
      if (imp.imported_by) {
        const { data: prof } = await (admin as any).from('profiles').select('full_name, email').eq('id', imp.imported_by).maybeSingle()
        byName = prof?.full_name || prof?.email || 'Unknown'
      }
      lastImport = { byName, committedAt: imp.committed_at }
    }
  }

  // A failed read shows "—" in the badge (never 0%); the directory itself still renders.
  const reconCounts = await getReconCounts(supabase).catch((e: unknown) => {
    console.error('[mcdo-stores] reconcile counts unavailable', e)
    return null
  })
  const reconPct = !reconCounts || reconCounts.activeTotal === 0
    ? 0 : Math.round((reconCounts.activeResolved / reconCounts.activeTotal) * 100)

  return (
    <div>
      <McDonaldsTabBar />
      <div className="flex items-center justify-between border-b border-gray-200 bg-white px-4 md:px-6 py-3">
        <div>
          <h1 className="text-lg font-semibold text-gray-900">McDonald&apos;s Stores</h1>
          <p className="text-sm text-gray-500">Store directory with PC and Restaurant General Manager contacts.</p>
        </div>
        <div className="flex items-center gap-3">
          <span className="rounded-md bg-gray-50 border border-gray-200 px-2.5 py-1 text-xs text-gray-600"
            title={`Active McDo detachments linked to a store or marked non-store${reconCounts && reconCounts.activeFranchise > 0 ? ` (${reconCounts.activeFranchise} franchise post${reconCounts.activeFranchise === 1 ? '' : 's'})` : ''}`}>
            Reconciled{' '}
            {reconCounts
              ? <><span className="font-semibold text-gray-900">{reconPct}%</span><span className="text-gray-400"> ({reconCounts.activeResolved}/{reconCounts.activeTotal})</span></>
              : <span className="font-semibold text-gray-900" title="The counts could not be read; reload to retry">—</span>}
          </span>
          {isAdmin && (
            <Link href="/dashboard/reports/securityassistant/mcdonalds/stores/import"
              className="rounded-md border border-gray-300 px-3 py-1.5 text-sm font-medium text-gray-700 hover:bg-gray-50">
              Import org chart
            </Link>
          )}
          {canEdit && (
            <Link href="/dashboard/reports/securityassistant/mcdonalds/stores/reconcile"
              className="rounded-md bg-blue-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-blue-700">
              Reconcile detachments
            </Link>
          )}
        </div>
      </div>
      <McdoStoresClient rows={rows} canEdit={canEdit} sourceQuarter={sourceQuarter} lastImport={lastImport} />
    </div>
  )
}
