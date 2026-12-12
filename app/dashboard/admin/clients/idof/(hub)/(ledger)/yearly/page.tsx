// app/dashboard/admin/clients/idof/(hub)/(ledger)/yearly/page.tsx
//
// Yearly Summary tab — split out of the old (ledger)/page.tsx's ?tab=yearly
// branch into its own route now that the hub routes tabs by pathname. The
// layout gate ('clients') runs concurrently with this page, so the page,
// YearlyContent and LedgerHeader each call requireLedgerAccess(). The KPI header
// (LedgerHeader) is rendered below as a sibling of YearlyContent, not
// awaited by this page, so the header's fetch and this tab's own fetch run
// concurrently instead of one blocking the other.
import { loadYearEntries, loadIdofYears } from '@/lib/idof/yearly-query'
import { YearlySummaryClient } from '../../../YearlySummaryClient'
import { LedgerHeader } from '../LedgerHeader'
import { requireLedgerAccess } from '../ledger-gate'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'

export const metadata = { title: 'IDOF Yearly Summary' }

export const dynamic = 'force-dynamic'

export default async function IdofYearlyPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>
}) {
  await requireLedgerAccess()
  return (
    <>
      <LedgerHeader />
      <YearlyContent searchParams={searchParams} />
    </>
  )
}

async function YearlyContent({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>
}) {
  await requireLedgerAccess()
  const params = await searchParams
  const years = await loadIdofYears()
  const requested = typeof params.year === 'string' && /^\d{4}$/.test(params.year) ? Number(params.year) : null
  const year = requested ?? years[0] ?? Number(getRequestTodayPHT().slice(0, 4))
  const includeTemporary = params.temp === '1'
  const entries = await loadYearEntries(year)
  return <YearlySummaryClient year={year} years={years} includeTemporary={includeTemporary} entries={entries} />
}
