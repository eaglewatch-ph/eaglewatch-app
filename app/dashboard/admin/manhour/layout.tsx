import { requireAdminSection } from '@/lib/admin-rbac/require'
import { sectionTitle } from '@/lib/tab-title'
import HubTabs from '@/components/nav/HubTabs'

export const metadata = { title: sectionTitle('Manhour') }


// Two hubs live under here (lib/nav/hubs.ts): Manhour Checks (Biometrics Audit |
// Manpower Deviation | Single-Post Recon) and DMC & DAR. Each strip shows only
// on its own tab pages; every other manhour page renders without one.
export default async function Layout({ children }: { children: React.ReactNode }) {
  await requireAdminSection('manhour')
  return (
    <>
      <HubTabs hub="manhour-checks" />
      <HubTabs hub="dmc-dar" />
      {children}
    </>
  )
}
