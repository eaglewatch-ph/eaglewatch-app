// app/dashboard/admin/human-resources/scan-retention/page.tsx
// Old 201 scans past the retention period (owner extra f). The Human Resources layout gates the section. Admins who can also see Deployment
// use the "Old Scans" tab of 201 Files Audit instead (this redirects them there); HR-only admins keep this page and its sidebar row.
import { redirect } from 'next/navigation'
import { getAdminAccess, canViewSection } from '@/lib/admin-rbac/access'
import OldScansPanel from '@/components/doc201/OldScansPanel'

export const metadata = { title: 'Old Scans' }

export default async function Page() {
  if (canViewSection(await getAdminAccess(), 'deployment')) redirect('/dashboard/admin/deployment/expiring-files?tab=old-scans')
  return (
    <div className="p-4 sm:p-6">
      <OldScansPanel headingLevel="h1" />
    </div>
  )
}
