import { requireAdminSection } from '@/lib/admin-rbac/require'
import { sectionTitle } from '@/lib/tab-title'
import ReportToolsShell from '@/components/nav/ReportToolsShell'

export const metadata = { title: sectionTitle('Sound-off Duplicates') }


export default async function Layout({ children }: { children: React.ReactNode }) {
  // Sound-off duplicates is a Report Tools hub tab (lib/nav/report-tools.ts).
  await requireAdminSection('reports-admin')
  return <ReportToolsShell>{children}</ReportToolsShell>
}
