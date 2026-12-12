// app/dashboard/admin/deployment/expiring-files/document-types/page.tsx
import { requireAdminSection } from '@/lib/admin-rbac/require'
import { requireDocumentEdit } from '@/lib/admin-rbac/document-edit'
import { listDocumentTypes } from '@/lib/employees/document-types'
import DocumentTypesManager from './DocumentTypesManager'

export const metadata = { title: '201 Files Audit — Document Types' }


export default async function Page() {
  await requireAdminSection('deployment')
  const canEdit = (await requireDocumentEdit()).ok
  const types = await listDocumentTypes({ includeInactive: true })
  return (
    <div className="p-4 sm:p-6 max-w-4xl">
      <h1 className="text-lg font-semibold mb-1">Document Types</h1>
      <p className="text-sm text-zinc-600 mb-4">
        Configure the document types tracked by the 201 Files Audit register, their default
        validity, whether they are required, and the 3 reminder tiers (days before expiry).
      </p>
      <DocumentTypesManager initialTypes={types} canEdit={canEdit} />
    </div>
  )
}
