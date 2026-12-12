import { requireAdminSection } from '@/lib/admin-rbac/require'
import { redirectToVisibleTabIfDenied } from '../../hub-access'

export default async function Layout({ children }: { children: React.ReactNode }) {
  await redirectToVisibleTabIfDenied('clients')
  await requireAdminSection('clients')
  return <>{children}</>
}
