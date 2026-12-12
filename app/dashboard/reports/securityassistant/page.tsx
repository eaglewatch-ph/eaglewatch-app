// app/dashboard/reports/securityassistant/page.tsx
import { SaHomeView } from '@/components/sa-home/SaHomeView'
import { requireSectionViewPage } from '@/lib/admin-rbac/require'

export const metadata = { title: 'SA Home' }


export const dynamic = 'force-dynamic'

export default async function SaHomePage({
  searchParams,
}: { searchParams: Promise<{ preview?: string; as?: string; client?: string }> }) {
  await requireSectionViewPage('reports-sa')
  return <SaHomeView searchParams={searchParams} />
}
