import { sectionTitle } from '@/lib/tab-title'

export const metadata = { title: sectionTitle('Clients') }

// The Clients section gate lives one level down (batches/, companies/,
// detachments/, payroll-periods/, idof/, and post-proposals/) so the IDOF
// hub's Augmentation tab can be gated on reports-admin alone. Guarded by
// __tests__/app/admin-clients-gates.test.ts.
export default function Layout({ children }: { children: React.ReactNode }) {
  return <>{children}</>
}
