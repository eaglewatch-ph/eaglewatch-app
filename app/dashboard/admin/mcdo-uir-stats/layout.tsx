import { requireAdminSection } from '@/lib/admin-rbac/require'
import { sectionTitle } from '@/lib/tab-title'

export const metadata = { title: sectionTitle('McDo UIR Stats') }

export default async function McdoSendingLayout({ children }: { children: React.ReactNode }) {
  await requireAdminSection('reports-admin')
  return <>{children}</>
}
