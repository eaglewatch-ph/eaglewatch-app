import { requireAdminSection } from '@/lib/admin-rbac/require'
import { sectionTitle } from '@/lib/tab-title'

export const metadata = { title: sectionTitle('Training Kiosk') }

export default async function KioskLayout({ children }: { children: React.ReactNode }) {
  await requireAdminSection('training')
  return <div className="min-h-dvh bg-slate-50 text-slate-900">{children}</div>
}
