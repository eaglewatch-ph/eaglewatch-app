// app/(showcase)/dashboard/admin/showcase/layout.tsx
//
// Route-group escape hatch (spec §7 D1). Layout inheritance in the App Router
// is FOLDER-based: anything under app/dashboard/ gets the sidebar+header from
// app/dashboard/layout.tsx, and a route group INSIDE that folder cannot opt
// out. This root-level (showcase) group serves the same
// /dashboard/admin/showcase URL with only the root layout above it — so the
// auth + RBAC gates that the dashboard/admin layouts normally provide are
// replicated here. Keep both gates if this file is ever moved/copied.

import { redirect } from 'next/navigation'
import { requireAdmin } from '@/lib/auth'
import { requireAdminSection } from '@/lib/admin-rbac/require'
import AuthLockHangBanner from '@/components/auth/AuthLockHangBanner'

export default async function ShowcaseLayout({ children }: { children: React.ReactNode }) {
  try {
    await requireAdmin()
  } catch (e) {
    if ((e as { digest?: string })?.digest?.startsWith('NEXT_REDIRECT')) throw e
    redirect('/dashboard/overview')
  }
  await requireAdminSection('clients') // showcase is view-gated on the clients section
  return (
    <div className="h-dvh w-full overflow-hidden bg-[#0a0f1c]">
      {/* The wallboard's realtime feeds can hit a stuck sign-in lock too; floats over the full-screen map. */}
      <AuthLockHangBanner variant="floating" />
      {children}
    </div>
  )
}
