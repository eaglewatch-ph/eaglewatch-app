import { requireAdminSection } from '@/lib/admin-rbac/require'
import { sectionTitle } from '@/lib/tab-title'
import HubTabs from '@/components/nav/HubTabs'

export const metadata = { title: sectionTitle('Discipline Cases') }


// View gate for the Discipline section. Relocated out of /deployment/ so a
// discipline-only admin can reach this without carrying Deployment access —
// the deployment layout's requireAdminSection('deployment') no longer wraps it.
// Overview | Cases share one sidebar entry (lib/nav/hubs.ts).
export default async function Layout({ children }: { children: React.ReactNode }) {
  await requireAdminSection('discipline')
  return (
    <>
      <HubTabs hub="discipline" />
      {children}
    </>
  )
}
