import { requireAdminSection } from '@/lib/admin-rbac/require'
import { sectionTitle } from '@/lib/tab-title'
import HubTabs from '@/components/nav/HubTabs'

export const metadata = { title: sectionTitle('Training') }


// One strip for every training page (lib/nav/hubs.ts); it replaced the per-page
// TrainingLensTabs row, so Overview and the lenses are tabs of the same row.
export default async function Layout({ children }: { children: React.ReactNode }) {
  await requireAdminSection('training')
  return (
    <>
      <HubTabs hub="training" />
      {children}
    </>
  )
}
