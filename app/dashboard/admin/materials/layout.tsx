import { requireAdminSection } from '@/lib/admin-rbac/require'
import { sectionTitle } from '@/lib/tab-title'

export const metadata = { title: sectionTitle('Materials') }


export default async function Layout({ children }: { children: React.ReactNode }) {
  await requireAdminSection('materials')
  return <>{children}</>
}
