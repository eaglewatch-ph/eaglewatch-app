import { requireAdmin } from '@/lib/auth'
import { requireAdminSection } from '@/lib/admin-rbac/require'
import { redirectToVisibleTabIfDenied } from '../../hub-access'
import { sectionTitle } from '@/lib/tab-title'

export const metadata = { title: sectionTitle('Augmentation Reports') }


export const dynamic = 'force-dynamic'

export default async function AugmentationDetailLayout({
  children,
}: {
  children: React.ReactNode
}) {
  await requireAdmin()
  // A single augmentation report's detail page (IDOF Hub A) — lives outside
  // the (hub) route group on purpose, so it keeps its own page shell with no
  // tab strip, which is why this layout is a separate copy of the queue
  // tab's gate ((hub)/augmentation/layout.tsx) rather than shared via the
  // route tree. Same reports-admin key either way.
  // Same steer as the hub tabs: a clients-only admin following an
  // augmentation link lands on the hub, not /dashboard.
  await redirectToVisibleTabIfDenied('reports-admin')
  await requireAdminSection('reports-admin')
  return <>{children}</>
}
