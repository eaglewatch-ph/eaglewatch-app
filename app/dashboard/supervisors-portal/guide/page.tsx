// app/dashboard/supervisors-portal/guide/page.tsx
//
// The Supervisors Portal guide. Static — no data fetching, no ?det= scope;
// the portal layout.tsx already gates on requireSupervisorOrAdminPage().
// Assets convention: public/guides/supervisors-portal/ (session-gated by
// the /guides/* middleware carve-out from #652).

import type { Metadata } from 'next'
import PortalGuide from '@/components/supervisors-portal/guide/PortalGuide'

export const metadata: Metadata = { title: 'Portal Guide' }

export default function PortalGuidePage() {
  return (
    <div className="mx-auto w-full max-w-3xl p-4 sm:p-6">
      <PortalGuide />
    </div>
  )
}
