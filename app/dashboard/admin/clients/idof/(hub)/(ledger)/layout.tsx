// app/dashboard/admin/clients/idof/(hub)/(ledger)/layout.tsx
//
// The ledger group's gate only — History Log ((ledger)/page.tsx) and Yearly
// Summary ((ledger)/yearly/page.tsx). The "Overview" KPI row that used to
// render here moved into LedgerHeader.tsx (rendered per page, at the top of
// each) so History↔Yearly navigation shows fresh KPI numbers instead of the
// layout's first-mount snapshot persisting across client nav — see
// LedgerHeader.tsx's header comment for why.
//
// __tests__/app/admin-clients-gates.test.ts regex-scans this file's code (not
// its comments) for the section-gate call below — keep the key a string literal.
import { requireAdminSection } from '@/lib/admin-rbac/require'
import { redirectToVisibleTabIfDenied } from '../../hub-access'

export default async function IdofLedgerLayout({ children }: { children: React.ReactNode }) {
  await redirectToVisibleTabIfDenied('clients')
  await requireAdminSection('clients')

  return <>{children}</>
}
