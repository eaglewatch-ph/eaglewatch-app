import { requireAdmin } from '@/lib/auth'
import { sectionTitle } from '@/lib/tab-title'

export const metadata = { title: sectionTitle('Guard Movement') }


export const dynamic = 'force-dynamic'

export default async function GuardMovementReportsLayout({
  children,
}: {
  children: React.ReactNode
}) {
  await requireAdmin()
  return <>{children}</>
}
