// app/dashboard/admin/page.tsx
import { AdminDashboard } from './AdminDashboard'

export const metadata = { title: 'Admin Dashboard' }


export const dynamic = 'force-dynamic' // session-dependent; no SSG

export default function AdminDashboardPage() {
  return <AdminDashboard />
}
