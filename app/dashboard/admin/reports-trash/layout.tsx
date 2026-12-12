import { requireAdminSection } from '@/lib/admin-rbac/require'
import { sectionTitle } from '@/lib/tab-title'

export const metadata = { title: sectionTitle('Trash') }


export default async function ReportsTrashLayout({ children }: { children: React.ReactNode }) {
  await requireAdminSection('reports-admin')
  return <>{children}</>
}
