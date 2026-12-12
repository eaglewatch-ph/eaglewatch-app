import { requireAdminSection } from '@/lib/admin-rbac/require'
import { sectionTitle } from '@/lib/tab-title'

export const metadata = { title: sectionTitle('Arrival Sound-Off') }


export const dynamic = 'force-dynamic'

export default async function ArrivalSoundoffsLayout({
  children,
}: {
  children: React.ReactNode
}) {
  // Same deployment-section view gate as the rest of /dashboard/admin/deployment
  // (the parent layout also gates this, but mirror it explicitly per the route).
  await requireAdminSection('deployment')
  return <>{children}</>
}
