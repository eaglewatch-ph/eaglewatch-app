// app/dashboard/admin/clients/idof/(hub)/(ledger)/page.tsx
//
// History Log — the IDOF hub's default tab. Everything that used to live
// here alongside it (the "Overview" KPI row, the old ?tab= strip, the Yearly
// Summary branch) has moved out: the KPI row into LedgerHeader.tsx (rendered
// below as a sibling of HistorySection, not awaited by this page, so the two
// data fetches run concurrently), and Yearly Summary into its own
// (ledger)/yearly/page.tsx now that the hub routes tabs by pathname instead
// of a query param.
//
// A legacy `?tab=` link (bookmarked, or from an old email) still redirects to
// the right place rather than 404ing or silently ignoring the param:
// `?tab=yearly` goes to /yearly, anything else (`?tab=history`, or any other
// value) just drops the param on this same path. A legacy `?waiting=1` goes to
// the Waiting on Accounting tab. All preserve every OTHER query param via qs().
//
// The ledger body itself lives in HistorySection.tsx, shared with the Waiting
// on Accounting tab.
import { redirect } from 'next/navigation'
import { qs } from '../../tabs'
import { LedgerHeader } from './LedgerHeader'
import { HistorySection } from './HistorySection'
import { requireLedgerAccess } from './ledger-gate'

export const metadata = { title: 'IDOF Command Center' }

export const dynamic = 'force-dynamic'

export default async function IdofHistoryPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>
}) {
  // Gate before anything renders (the layout renders concurrently, so it is not enough).
  await requireLedgerAccess()
  const params = await searchParams

  if (params.tab === 'yearly') {
    redirect(`/dashboard/admin/clients/idof/yearly${qs(params, ['tab'])}`)
  }
  if (params.tab !== undefined) {
    redirect(`/dashboard/admin/clients/idof${qs(params, ['tab'])}`)
  }
  // The "Waiting on Accounting" filter is its own tab now; a bookmarked or emailed ?waiting=1 link lands there.
  if (params.waiting === '1') {
    redirect(`/dashboard/admin/clients/idof/waiting-on-accounting${qs(params, ['waiting'])}`)
  }

  // LedgerHeader and HistorySection are both async server components
  // referenced here as sibling JSX — neither is awaited by this function, so
  // React fetches their data concurrently instead of one blocking the other.
  return (
    <>
      <LedgerHeader />
      <HistorySection params={params} />
    </>
  )
}
