import { redirect } from 'next/navigation'
import { requireAdminSection } from '@/lib/admin-rbac/require'
import { canEditSection } from '@/lib/admin-rbac/access'
import ImportClientIdsClient from './ImportClientIdsClient'
import ImportHistoryList from './ImportHistoryList'
import { loadClientIdImportHistory } from './history'

export const metadata = { title: 'Import Client IDs' }
export const dynamic = 'force-dynamic'

export default async function ImportClientIdsPage() {
  // UX gate only (copy of the 201 import page): the actions re-check requireAdminSectionEdit('clients', …) and are
  // the security boundary. companies/layout.tsx already gates the section for viewing.
  const access = await requireAdminSection('clients')
  if (!canEditSection(access, 'clients') || !access.isAdmin) redirect('/dashboard/admin/clients/companies')
  const history = await loadClientIdImportHistory()
  return (
    <div className="mx-auto max-w-5xl p-4 sm:p-6">
      <ImportClientIdsClient />
      <ImportHistoryList rows={history} isSuperAdmin={access.isSuperAdmin} />
    </div>
  )
}
