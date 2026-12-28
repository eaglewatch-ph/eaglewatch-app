import { requireSectionViewPage } from '@/lib/admin-rbac/require'
import { SevenDaySummaryTab, type SevenDaySummarySearchParams } from '../../../_shared/seven-day-summary-tab'

export const metadata = { title: "Planet Sports 7th-Day Duty summary" }

export const dynamic = 'force-dynamic'

export default async function SevenDaySummaryPage({ searchParams }: { searchParams: Promise<SevenDaySummarySearchParams> }) {
  await requireSectionViewPage('reports-sa')
  return <SevenDaySummaryTab clientKind="planet-sports" searchParams={searchParams} />
}
