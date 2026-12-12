import { requireAdminSection } from '@/lib/admin-rbac/require'
import { Toaster } from '@/components/ui/sonner'
import { sectionTitle } from '@/lib/tab-title'

export const metadata = { title: sectionTitle('Training Kiosk') }

export default async function KioskLayout({ children }: { children: React.ReactNode }) {
  await requireAdminSection('training')
  return (
    <div className="min-h-dvh bg-slate-50 text-slate-900">
      {children}
      {/* The kiosk sits outside the dashboard layout (the only other Toaster): without this the blocked-tab "Open lesson" fallback queued by openPendingTab().show() never shows. */}
      <Toaster richColors position="top-center" />
    </div>
  )
}
