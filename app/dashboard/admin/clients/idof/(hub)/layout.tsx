// app/dashboard/admin/clients/idof/(hub)/layout.tsx
//
// The IDOF hub's neutral shell — page container, h1/subtitle and the tab
// strip, shared by all five tabs (History Log, Yearly Summary, Posts vs
// IDOF, Post Proposals, Augmentation).
//
// Deliberately NO requireAdminSection() here: this route group sits between
// idof/ (no layout of its own) and each tab's own layout.tsx, and Augmentation
// is gated on 'reports-admin' while every other tab is gated on 'clients' —
// a gate here would double-gate the 'clients' tabs and wrongly gate
// Augmentation on 'clients' too. Each tab's own layout carries its real gate;
// this one only calls requireAdmin() (any admin) so a signed-out or non-admin
// request never reaches far enough to see which tabs it can't view.
// Guarded by __tests__/app/admin-clients-gates.test.ts.
import { redirect } from 'next/navigation'
import { requireAdmin } from '@/lib/auth'
import { visibleHubTabs } from '../hub-access'
import { TabStrip } from '../TabStrip'

export default async function IdofHubLayout({ children }: { children: React.ReactNode }) {
  await requireAdmin()
  const tabs = await visibleHubTabs()
  // An admin classified out of BOTH sections would otherwise see an empty
  // tab strip and a blank page. An admin who can view only ONE section is
  // steered to a tab they can open by each tab layout's
  // redirectToVisibleTabIfDenied() (see ../hub-access.ts).
  if (!tabs.length) redirect('/dashboard')

  return (
    <div className="p-4 sm:p-6 max-w-7xl mx-auto">
      <h1 className="text-xl font-semibold">IDOF Command Center</h1>
      <p className="text-sm text-gray-500 mb-4">
        Authorized headcount, the posts that deliver it, and the requests that change them.
      </p>
      <TabStrip tabs={tabs} />
      <div className="mt-4">{children}</div>
    </div>
  )
}
