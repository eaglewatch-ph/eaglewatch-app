// app/dashboard/admin/clients/idof/(hub)/shift-changes/layout.tsx
//
// Shift-Time Changes tab of the IDOF hub (moved from /clients/detachments/shift-changes, which now redirects here).
// Same permission the page always required: the 'clients' section view. An admin who cannot view it but can view
// another hub tab is steered to that tab first (see ../../hub-access.ts).
import { requireAdminSection } from '@/lib/admin-rbac/require'
import { redirectToVisibleTabIfDenied } from '../../hub-access'

export default async function Layout({ children }: { children: React.ReactNode }) {
  await redirectToVisibleTabIfDenied('clients')
  await requireAdminSection('clients')
  return <>{children}</>
}
