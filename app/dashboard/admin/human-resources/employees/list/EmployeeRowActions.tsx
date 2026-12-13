'use client'

// The main action ("Open profile") and the "Action ···" menu of an Employees row. Same shape as the Guard Requests row actions:
// the menu holds links, File Movement (opens the quick-file movement form: the page's one movement entry) and Copy All Details.
import Link from 'next/link'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import RowMenu, { type RowMenuItem } from '@/components/admin/list/RowMenu'
import { employeeStatusText } from '@/lib/employees'
import { useQuickFile } from '@/components/quick-file/use-quick-file'
import type { EmployeeRow } from './employee-config'
import { TAP_MD } from '@/lib/ui/tap-target'

const profileHref = (id: string) => `/dashboard/admin/human-resources/employees/${id}`

function fmtDate(d: string | null): string {
  if (!d) return ''
  return new Date(d + 'T12:00:00Z').toLocaleDateString('en-PH', { month: 'short', day: 'numeric', year: 'numeric' })
}

export function EmployeeMainAction({ row }: { row: EmployeeRow }) {
  return (
    <Button asChild variant="outline" className={TAP_MD}>
      {/* tap-ok: the Button around it is the 44 px tap target and the link fills it */}
      <Link href={profileHref(row.id)} aria-label={`Open profile of ${row.full_name ?? 'employee'}`}>Open profile</Link>
    </Button>
  )
}

/** "Copy All Details": the row as tab-separated text on the clipboard (a blocked clipboard says so in a toast, never a native alert). */
export async function copyEmployeeDetails(row: EmployeeRow): Promise<void> {
  const parts = [
    row.guard_code ?? '',
    row.full_name ?? '',
    row.employee_type ?? '',
    row.status ? employeeStatusText(row.status) : '',
    row.detachment_name ?? '',
    fmtDate(row.start_date),
    fmtDate(row.end_date),
  ]
  try {
    await navigator.clipboard.writeText(parts.join('\t'))
    toast.success('Details copied.')
  } catch {
    toast.error('Copy failed. Your browser may not allow clipboard access.')
  }
}

type MenuProps = {
  row: EmployeeRow
  /** HR edit: gates Edit Employee. */
  canEdit: boolean
  /** Deployment edit: gates File Movement (adminSubmitMovement refuses without it). */
  canFileMovement: boolean
}

export function EmployeeMenu({ row, canEdit, canFileMovement }: MenuProps) {
  const quickFile = useQuickFile()
  const items: RowMenuItem[] = []
  if (canFileMovement) {
    items.push({
      key: 'movement', label: 'File Movement',
      onSelect: () => quickFile.open({
        kind: 'movement',
        audience: 'admin',
        scope: { mode: 'admin' },
        guard: {
          id: row.id,
          full_name: row.full_name ?? '',
          guard_code: row.guard_code ?? '',
          guard_position: row.position ?? '',
          detachment_id: row.detachment_id ?? '',
        },
        ...(row.detachment_id && row.detachment_name
          ? { detachment: { id: row.detachment_id, label: row.detachment_name } }
          : {}),
      }),
    })
  }
  items.push({ key: 'history', label: 'Movement History', href: `${profileHref(row.id)}?tab=movements` })
  items.push({ key: 'copy', label: 'Copy All Details', onSelect: () => { void copyEmployeeDetails(row) } })
  if (canEdit) items.push({ key: 'edit', label: 'Edit Employee', href: `${profileHref(row.id)}/edit` })
  return <RowMenu who={row.full_name ?? 'employee'} items={items} />
}
