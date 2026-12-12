import { createClient } from '@/lib/supabase/server'
import { requireAdmin } from '@/lib/auth'
import { getAdminAccess, canEditSection } from '@/lib/admin-rbac/access'
import MasterListShell from '@/components/master-lists/MasterListShell'
import ReadOnlyNotice from '@/components/master-lists/ReadOnlyNotice'
import PayrollPeriodsTable from './PayrollPeriodsTable'
import type { PayrollPeriod, PayrollBatch } from '@/types/master-lists'
import { PAYROLL_PERIOD_GRACE_DAYS_KEY, parseGraceDaysSetting } from '@/lib/payroll/period-auto-close'

export const metadata = { title: 'Payroll Periods' }


export default async function PayrollPeriodsPage() {
  await requireAdmin()
  const canEdit = canEditSection(await getAdminAccess(), 'clients')
  const supabase = await createClient()
  const [{ data: periods }, { data: batches }, { data: graceRow, error: graceError }] = await Promise.all([
    supabase.from('payroll_periods').select('*').order('start_date', { ascending: true }),
    supabase.from('payroll_batches').select('*').eq('active', true).order('batch_number'),
    supabase.from('app_settings').select('value').eq('key', PAYROLL_PERIOD_GRACE_DAYS_KEY).maybeSingle(),
  ])
  // A failed read leaves the helper line out rather than quoting a number the job may not use.
  const autoCloseGraceDays = graceError ? undefined : parseGraceDaysSetting((graceRow as { value: string | null } | null)?.value)

  return (
    <MasterListShell
      title="Payroll Periods"
      description="Concrete pay periods (24 per year). Each period has a code and exact date range."
      notice={
        canEdit ? undefined : (
          <ReadOnlyNotice>
            Read-only — your classification can view payroll periods but not change them, or open and close a period.
          </ReadOnlyNotice>
        )
      }
    >
      <PayrollPeriodsTable
        initialData={(periods ?? []) as PayrollPeriod[]}
        batches={(batches ?? []) as PayrollBatch[]}
        canEdit={canEdit}
        autoCloseGraceDays={autoCloseGraceDays}
      />
    </MasterListShell>
  )
}
