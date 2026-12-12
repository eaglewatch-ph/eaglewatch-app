import { requireAdminSection } from '@/lib/admin-rbac/require'
import { sectionTitle } from '@/lib/tab-title'

export const metadata = { title: sectionTitle('Deployment') }


export default async function Layout({ children }: { children: React.ReactNode }) {
  await requireAdminSection('deployment')
  return <>{children}</>
}
