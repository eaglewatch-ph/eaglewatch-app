// app/dashboard/admin/clients/idof/(hub)/(ledger)/ledger-gate.ts
//
// The one gate for everything under (ledger)/ that reads the IDOF ledger with
// the service-role client: HistorySection, LedgerHeader, YearlyContent and the
// three page functions. Next renders a page, its layout and every sibling
// server component concurrently, so (ledger)/layout.tsx alone does not stop a
// read; each reader calls this before touching data. The steer runs first so a
// reports-admin-only admin lands on Augmentation, not /dashboard. Same pair as
// shift-changes/page.tsx, plus the admin-tier check the CSV export route makes.
import { redirect } from 'next/navigation'
import { requireAdminSection } from '@/lib/admin-rbac/require'
import { redirectToVisibleTabIfDenied } from '../../hub-access'

export async function requireLedgerAccess(): Promise<void> {
  await redirectToVisibleTabIfDenied('clients')
  const access = await requireAdminSection('clients')
  if (!access.isAdmin) redirect('/dashboard')
}
