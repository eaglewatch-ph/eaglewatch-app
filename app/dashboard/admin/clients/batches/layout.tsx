import { requireAdminSection } from '@/lib/admin-rbac/require'

export default async function Layout({ children }: { children: React.ReactNode }) {
  await requireAdminSection('clients')
  return <>{children}</>
}
