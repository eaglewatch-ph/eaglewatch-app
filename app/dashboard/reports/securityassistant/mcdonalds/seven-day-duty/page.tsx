import { requireSectionViewPage } from '@/lib/admin-rbac/require'
import { SevenDayTab, type SevenDaySearchParams } from '../../_shared/seven-day-tab'

export const metadata = { title: "McDonald's 7th-Day Duty" }

export const dynamic = 'force-dynamic'

export default async function SevenDayDutyPage({ searchParams }: { searchParams: Promise<SevenDaySearchParams> }) {
  await requireSectionViewPage('reports-sa')
  return <SevenDayTab clientKind="mcdonalds" searchParams={searchParams} />
}
