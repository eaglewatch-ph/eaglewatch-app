import { requireAdminSection } from '@/lib/admin-rbac/require'
import HubTabs from '@/components/nav/HubTabs'

// Companies | Client Groups | Logo Manager share one sidebar entry (lib/nav/hubs.ts).
export default async function Layout({ children }: { children: React.ReactNode }) {
  await requireAdminSection('clients')
  return (
    <>
      <HubTabs hub="companies" />
      {children}
    </>
  )
}
