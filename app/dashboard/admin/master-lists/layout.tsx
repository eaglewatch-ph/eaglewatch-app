import { requireAdminSection } from '@/lib/admin-rbac/require'
import { sectionTitle } from '@/lib/tab-title'

export const metadata = { title: sectionTitle('Master Lists') }

// View gate for the whole Master Lists subtree.
export default async function MasterListsLayout({ children }: { children: React.ReactNode }) {
  await requireAdminSection('master-lists')
  return <>{children}</>
}
