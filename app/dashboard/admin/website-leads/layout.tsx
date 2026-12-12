import { requireAdminSection } from '@/lib/admin-rbac/require'
import { sectionTitle } from '@/lib/tab-title'

export const metadata = { title: sectionTitle('Website Leads') }

export default async function Layout({ children }: { children: React.ReactNode }) {
  await requireAdminSection('website-leads')
  return <>{children}</>
}
