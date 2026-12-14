import { cn } from '@/lib/utils'
import { WIDE_PAGE } from '@/lib/ui/page-width'
import { notFound } from 'next/navigation'
import { createClient } from '@/lib/supabase/server'
import { requireAdmin } from '@/lib/auth'
import { employeeNameForTitle } from '@/lib/page-titles'
import { PageHeading } from '@/components/ui/page-heading'
import { Panel } from '@/components/ui/panel'
import { LoadFailedAlert } from '@/components/ui/load-failed-alert'
import AccessibilityHistoryTable from './AccessibilityHistoryTable'
import { readFailed } from '../read-status'
import { BreadcrumbName } from '@/components/nav/breadcrumbs/BreadcrumbContext'

export async function generateMetadata({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params
  const name = await employeeNameForTitle(id)
  return { title: name ? `Accessibility — ${name}` : 'Employee Accessibility' }
}


type Report = {
  id: string
  submitted_at: string
  had_changes: boolean
  changed_fields: string[] | null
}

function humanField(k: string): string {
  return k.replace(/_/g, ' ').replace(/^\w/, (c) => c.toUpperCase())
}

export default async function EmployeeAccessibilityHistoryPage({
  params,
}: {
  params: Promise<{ id: string }>
}) {
  await requireAdmin()
  const { id } = await params
  const supabase = await createClient()

  const { data: employee } = await supabase
    .from('employees')
    .select('id, full_name, guard_code')
    .eq('id', id)
    .maybeSingle<{ id: string; full_name: string | null; guard_code: string | null }>()
  if (!employee) notFound()

  // A failed read is an alert, never "No Accessibility Reports submitted yet."
  const res = await supabase
    .from('accessibility_reports')
    .select('id, submitted_at, had_changes, changed_fields')
    .eq('employee_id', id)
    .order('submitted_at', { ascending: false })
  const failed = readFailed(res)
  const reports = ((res.data ?? []) as Report[]).map((r) => ({
    id: r.id,
    submitted_at: r.submitted_at,
    had_changes: r.had_changes,
    changed: r.changed_fields && r.changed_fields.length > 0 ? r.changed_fields.map(humanField).join(', ') : '',
  }))

  return (
    <div className={cn(WIDE_PAGE, 'space-y-6 py-6')}>
      <BreadcrumbName value={id} label={employee.full_name} />

      <PageHeading
        title="Accessibility report history"
        caption={`${employee.full_name ?? 'Employee'}${employee.guard_code ? ` · Guard code ${employee.guard_code}` : ''}`}
      />

      {failed ? (
        <LoadFailedAlert what="the accessibility reports" />
      ) : reports.length === 0 ? (
        <Panel className="p-6 text-center text-sm text-muted-foreground">No Accessibility Reports submitted yet.</Panel>
      ) : (
        <AccessibilityHistoryTable rows={reports} />
      )}
    </div>
  )
}
