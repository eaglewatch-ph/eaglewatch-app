// app/dashboard/admin/reports/post-inspections/layout.tsx
import { requireAdminSection } from '@/lib/admin-rbac/require'
import { sectionTitle } from '@/lib/tab-title'

export const metadata = { title: sectionTitle('Post Inspections') }


export default async function Layout({ children }: { children: React.ReactNode }) {
  // Nested gate: the parent reports/ layout already requires reports-admin;
  // this adds the post-inspections key (intersection — manhour-dmc precedent).
  await requireAdminSection('post-inspections')
  return <>{children}</>
}
