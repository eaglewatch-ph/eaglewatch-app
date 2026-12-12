// app/dashboard/admin/deployment/expiring-files/missing/MissingDocsView.tsx
import { loadMissingDashboard } from './queries'
import MissingDocsPanel from './MissingDocsPanel'
import { describeComplianceExclusions } from '@/lib/employees/document-compliance-scope'

export default async function MissingDocsView({
  detachmentId,
  employeeId,
}: {
  detachmentId?: string
  employeeId?: string
}) {
  // Single data pass — pages the workforce once and derives both tables (rendered by MissingDocsPanel, which owns the Documents filter).
  const { byType: summary, byDetachment, typeLabels, typeKeys, excluded } = await loadMissingDashboard({ detachmentId, employeeId })
  const exclusionNote = describeComplianceExclusions(excluded)

  return (
    <div className="space-y-3">
      <p className="text-sm text-gray-600">
        Required-document coverage across{' '}
        {employeeId ? 'this guard' : detachmentId ? 'this detachment' : 'the active workforce'}.
        Coverage grows as documents are recorded.
      </p>

      {exclusionNote && <p className="text-xs text-gray-500">{exclusionNote}</p>}

      <MissingDocsPanel summary={summary} byDetachment={byDetachment} typeLabels={typeLabels} typeKeys={typeKeys} />
    </div>
  )
}
