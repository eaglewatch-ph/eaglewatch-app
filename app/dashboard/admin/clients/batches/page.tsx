import { createClient } from '@/lib/supabase/server'
import { requireAdmin } from '@/lib/auth'
import { getAdminAccess, canEditSection } from '@/lib/admin-rbac/access'
import MasterListShell from '@/components/master-lists/MasterListShell'
import ReadOnlyNotice from '@/components/master-lists/ReadOnlyNotice'
import PayrollBatchesTable from './PayrollBatchesTable'
import BillingBatchesTable from './BillingBatchesTable'
import type { PayrollBatch, BillingBatch } from '@/types/master-lists'

export const metadata = { title: 'Batches' }


export default async function BatchesPage() {
  await requireAdmin()
  const canEdit = canEditSection(await getAdminAccess(), 'clients')
  const supabase = await createClient()
  const [{ data: payroll }, { data: billing }] = await Promise.all([
    supabase.from('payroll_batches').select('*').order('batch_number'),
    supabase.from('billing_batches').select('*').order('batch_number'),
  ])

  return (
    <MasterListShell
      title="Batches"
      description="Day-of-month batch schedules that auto-repeat every month."
      notice={
        canEdit ? undefined : (
          <ReadOnlyNotice>
            Read-only — your classification can view batch schedules but not change them.
          </ReadOnlyNotice>
        )
      }
    >
      <div className="space-y-10">
        <section className="space-y-3">
          <h2 className="text-sm font-semibold text-gray-500 uppercase tracking-wider">Payroll Batches</h2>
          <PayrollBatchesTable initialData={(payroll ?? []) as PayrollBatch[]} canEdit={canEdit} />
        </section>

        <section className="space-y-3">
          <h2 className="text-sm font-semibold text-gray-500 uppercase tracking-wider">Billing Batches</h2>
          <BillingBatchesTable initialData={(billing ?? []) as BillingBatch[]} canEdit={canEdit} />
        </section>
      </div>
    </MasterListShell>
  )
}
