import { requireAdminSection } from '@/lib/admin-rbac/require'
import { sectionTitle } from '@/lib/tab-title'

export const metadata = { title: sectionTitle('Reports') }


export default async function Layout({ children }: { children: React.ReactNode }) {
  // Admin-side reports (e.g. allowance-review) live under the Admin
  // Reports NavGroup.
  await requireAdminSection('reports-admin')
  return <>{children}</>
}
