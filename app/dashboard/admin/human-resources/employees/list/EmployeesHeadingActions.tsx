'use client'

// The page-heading actions of the Employees list: Add Employee (the page's one main action), Export and the way back to the Employees dashboard.
// Client components because the CSV export is (a server action fetched on click); the page that mounts them is a server component.
import Link from 'next/link'
import { Plus } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { ListExportMenu } from '@/components/dashboard/ListExportMenu'
import type { ColumnDef as CsvColumnDef } from '@/lib/dashboard/csv-export'
import { TAP_MD } from '@/lib/ui/tap-target'
import { exportEmployeeRows } from '../export-actions'
import type { ExportRow } from '../export-loader'

export function EmployeeAddButton() {
  return (
    <Button asChild className={TAP_MD}>
      {/* tap-ok: the Button around it is the 44 px tap target and the link fills it */}
      <Link href="/dashboard/admin/human-resources/employees/new"><Plus aria-hidden="true" />Add Employee</Link>
    </Button>
  )
}

export function EmployeeExportButton({ label, filename, columns, exportParams }: {
  label: string
  filename: string
  columns: CsvColumnDef<ExportRow>[]
  exportParams: Record<string, string | undefined>
}) {
  return (
    <ListExportMenu label={label} triggerLabel="Export" csv={{ filename, columns, fetchRows: () => exportEmployeeRows(exportParams) }} />
  )
}

export function EmployeeDashboardLink() {
  return (
    <Button asChild variant="ghost" className={TAP_MD}>
      {/* tap-ok: the Button around it is the 44 px tap target and the link fills it */}
      <Link href="/dashboard/admin/human-resources/employees">← Dashboard</Link>
    </Button>
  )
}

export function EmployeeNoLoginLink() {
  return (
    <Button asChild variant="outline" className={TAP_MD}>
      {/* tap-ok: the Button around it is the 44 px tap target and the link fills it */}
      <Link href="/dashboard/admin/human-resources/employees/no-login">No login</Link>
    </Button>
  )
}
