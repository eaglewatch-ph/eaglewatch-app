// app/dashboard/admin/clients/idof/(hub)/(ledger)/waiting-on-accounting/page.tsx
//
// Waiting on Accounting tab — the History Log ledger (same table, Accounting
// column, filters, pagination and CSV export) with the "sent to Accounting 7+
// days ago and not yet acknowledged" filter always on. The body is the shared
// HistorySection; the path itself carries the constraint, so no `?waiting=1`
// is needed (or honoured) here. The layout gate ('clients') is not enough on its own
// (Next renders it concurrently with this page), so the page, LedgerHeader and
// HistorySection each call requireLedgerAccess() before any service-role read.
import { LedgerHeader } from '../LedgerHeader'
import { HistorySection } from '../HistorySection'
import { requireLedgerAccess } from '../ledger-gate'

export const metadata = { title: 'IDOF Waiting on Accounting' }

export const dynamic = 'force-dynamic'

export default async function IdofWaitingOnAccountingPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>
}) {
  await requireLedgerAccess()
  const params = await searchParams
  // Sibling JSX, never awaited here: the header and the ledger fetch concurrently (same as the History Log).
  return (
    <>
      <LedgerHeader />
      <HistorySection params={params} waitingOnly />
    </>
  )
}
