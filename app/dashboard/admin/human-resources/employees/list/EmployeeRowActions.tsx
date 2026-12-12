'use client'

import Link from 'next/link'
import { useState } from 'react'
import { useResetTimer } from '@/lib/hooks/use-reset-timer'
import { MoreHorizontal, User, FileText, History, Clipboard, CheckCircle2, Pencil } from 'lucide-react'
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem,
  DropdownMenuSeparator, DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { employeeStatusText } from '@/lib/employees'
import { useQuickFile } from '@/components/quick-file/use-quick-file'
import type { EmployeeRow } from './employee-config'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'

function fmtDate(d: string | null): string {
  if (!d) return ''
  return new Date(d + 'T12:00:00Z').toLocaleDateString('en-PH', { month: 'short', day: 'numeric', year: 'numeric' })
}

type Props = {
  row: EmployeeRow
  /** HR edit: gates Edit Employee. */
  canEdit: boolean
  /** Deployment edit: gates File Movement / Change Status (adminSubmitMovement refuses without it). */
  canFileMovement: boolean
}

export default function EmployeeRowActions({ row, canEdit, canFileMovement }: Props) {
  const quickFile = useQuickFile()
  const [copied, setCopied] = useState(false)
  const flashTimer = useResetTimer()

  function openQuickFile() {
    quickFile.open({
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
    })
  }

  async function onCopyDetails() {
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
      setCopied(true)
      flashTimer.after(() => setCopied(false), 2000)
    } catch {
      alert('Copy failed — your browser may block clipboard access.')
    }
  }

  return (
    <div className="flex justify-end">
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <button
            type="button"
            aria-label="Employee actions"
            className={cn(TAP_MD, 'px-2 py-1 bg-gray-100 text-gray-700 rounded text-xs hover:bg-gray-200 inline-flex items-center gap-1')}
          >
            Action
            <MoreHorizontal className="w-3 h-3" />
          </button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-52">
          <DropdownMenuItem asChild>
            {/* tap-ok: DropdownMenuItem asChild — dropdown-menu.tsx merges its
                own flex/items-center AND TAP_MD onto this Link via Radix Slot */}
            <Link href={`/dashboard/admin/human-resources/employees/${row.id}`}>
              <User className="w-3.5 h-3.5 mr-2" />
              View Profile
            </Link>
          </DropdownMenuItem>

          {canFileMovement && (
            <DropdownMenuItem onClick={openQuickFile}>
              <FileText className="w-3.5 h-3.5 mr-2" />
              File Movement
            </DropdownMenuItem>
          )}

          <DropdownMenuItem asChild>
            {/* tap-ok: DropdownMenuItem asChild — dropdown-menu.tsx merges its
                own flex/items-center AND TAP_MD onto this Link via Radix Slot */}
            <Link href={`/dashboard/admin/human-resources/employees/${row.id}?tab=movements`}>
              <History className="w-3.5 h-3.5 mr-2" />
              Movement History
            </Link>
          </DropdownMenuItem>

          <DropdownMenuItem onClick={onCopyDetails}>
            {copied ? (
              <>
                <CheckCircle2 className="w-3.5 h-3.5 mr-2 text-green-600" />
                Copied!
              </>
            ) : (
              <>
                <Clipboard className="w-3.5 h-3.5 mr-2" />
                Copy All Details
              </>
            )}
          </DropdownMenuItem>

          {canEdit && (
            <>
              <DropdownMenuSeparator />
              <DropdownMenuItem asChild>
                {/* tap-ok: DropdownMenuItem asChild — dropdown-menu.tsx merges
                    its own flex/items-center AND TAP_MD onto this Link via Radix Slot */}
                <Link href={`/dashboard/admin/human-resources/employees/${row.id}/edit`}>
                  <Pencil className="w-3.5 h-3.5 mr-2" />
                  Edit Employee
                </Link>
              </DropdownMenuItem>
            </>
          )}

          {canFileMovement && (
            <>
              <DropdownMenuSeparator />
              {/* Intentional danger-styled alias of "File Movement" (spec:
                  "duplicate intent") — a status change IS a movement, so this
                  surfaces the same form, not a pre-filled terminal type. */}
              <DropdownMenuItem
                onClick={openQuickFile}
                className="text-red-600 focus:text-red-700 focus:bg-red-50"
              >
                <FileText className="w-3.5 h-3.5 mr-2" />
                Change Status ⚠️
              </DropdownMenuItem>
            </>
          )}
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  )
}
