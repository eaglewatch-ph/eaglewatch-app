import { requireAdminSection } from '@/lib/admin-rbac/require'
import { sectionTitle } from '@/lib/tab-title'

export const metadata = { title: sectionTitle('Non-Conforming Tags') }


export default async function Layout({ children }: { children: React.ReactNode }) {
  // Non-conforming tags are gated under the Human Resources NavGroup.
  await requireAdminSection('human-resources')
  return <>{children}</>
}
