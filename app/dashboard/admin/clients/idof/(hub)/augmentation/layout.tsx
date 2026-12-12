import { requireAdmin } from '@/lib/auth'
import { requireAdminSection } from '@/lib/admin-rbac/require'
import { redirectToVisibleTabIfDenied } from '../../hub-access'
import { sectionTitle } from '@/lib/tab-title'

export const metadata = { title: sectionTitle('Augmentation Reports') }


export const dynamic = 'force-dynamic'

export default async function AugmentationQueueLayout({
  children,
}: {
  children: React.ReactNode
}) {
  await requireAdmin()
  // Augmentation's queue tab inside the IDOF hub (IDOF Hub A) — gated on the
  // same reports-admin key as its detail page (augmentation/[id]/layout.tsx,
  // which carries this same gate because the detail page lives outside the
  // (hub) route group and so keeps its own page shell, with no tab strip).
  await redirectToVisibleTabIfDenied('reports-admin')
  await requireAdminSection('reports-admin')
  return <>{children}</>
}
