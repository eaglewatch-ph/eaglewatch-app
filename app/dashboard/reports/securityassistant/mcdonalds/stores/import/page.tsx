import { redirect } from 'next/navigation'
import Link from 'next/link'
import { createClient } from '@/lib/supabase/server'
import { getAuthUser } from '@/lib/auth'
import { isAdminRole, activeRolesOf } from '@/lib/roles'
import { getAdminAccess, canEditSection } from '@/lib/admin-rbac/access'
import McDonaldsTabBar from '@/components/nav/McDonaldsTabBar'
import ImportClient from './ImportClient'
import { createAdminClient } from '@/lib/supabase/admin'
import { loadImportHistory } from '@/lib/mcdo-stores/import/history'
import HistoryPanel from './HistoryPanel'
import { requireSectionViewPage } from '@/lib/admin-rbac/require'

export const metadata = { title: "McDonald's Store Import" }


export const revalidate = 0

export default async function ImportPage() {
  await requireSectionViewPage('reports-sa')
  const supabase = await createClient()
  const user = await getAuthUser()
  if (!user) redirect('/login')
  const { data: profile } = await supabase.from('profiles').select('roles, status').eq('id', user.id).single<{ roles: string[]; status: string }>()
  if (!isAdminRole(activeRolesOf(profile))) redirect('/dashboard/reports/securityassistant/mcdonalds/stores')

  // The isAdminRole redirect above means every viewer is an admin, so bare
  // canEditSection is the right narrowing. Key is 'reports-sa' — the section the
  // calling page lives under, which is also what every import action gates on.
  const access = await getAdminAccess()
  const canEdit = canEditSection(access, 'reports-sa')

  const history = await loadImportHistory(createAdminClient())

  return (
    <div>
      <McDonaldsTabBar />
      <div className="border-b border-gray-200 bg-white px-4 md:px-6 py-3">
        <div className="flex items-center gap-2 text-sm text-gray-500">
          <Link href="/dashboard/reports/securityassistant/mcdonalds/stores" className="hover:underline">Stores</Link>
          <span aria-hidden>›</span><span className="text-gray-700">Import org chart</span>
        </div>
        <h1 className="text-lg font-semibold text-gray-900">Import quarterly org chart</h1>
        <p className="text-sm text-gray-500">
          {canEdit
            ? "Upload the McDonald's org-chart file (or a store export) to refresh the directory. You'll preview every change before anything is saved."
            : "Read-only view of the McDonald's org-chart import history. You'll need edit access to run a new import."}
        </p>
        {!canEdit && (
          <div className="mt-2 rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800">
            Read-only — your classification can&rsquo;t edit the store import.
          </div>
        )}
      </div>
      <ImportClient canEdit={canEdit} />
      <HistoryPanel rows={history} canEdit={canEdit} />
    </div>
  )
}
