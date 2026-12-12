'use client'

import Link from 'next/link'
import { useState } from 'react'
import { useResetTimer } from '@/lib/hooks/use-reset-timer'
import { MoreHorizontal, Copy, Printer, CheckCircle2 } from 'lucide-react'
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'

export interface ClusterDetachment {
  id: string
  name: string
  contact_number: string | null
  address_1: string | null
  address_2: string | null
  city: string | null
  uniform_type: string | null
  duty_ds_start: string | null
}

interface Props {
  employeeId: string
  supervisorName: string | null
  supervisorContact: string | null
  cluster: ClusterDetachment[]
}

function formatAddress(d: ClusterDetachment): string {
  const parts = [d.address_1, d.address_2, d.city].filter(Boolean)
  return parts.length > 0 ? parts.join(', ') : '—'
}

function buildClipboardText(
  cluster: ClusterDetachment[],
  dcName: string | null,
  dcContact: string | null,
): string {
  const names = cluster.map((d) => d.name).join(' / ')
  const contacts = Array.from(new Set(cluster.map((d) => d.contact_number).filter(Boolean))) as string[]
  const contactLine = contacts.length > 0 ? contacts.join(' · ') : '—'
  const addressLine = cluster.map(formatAddress).filter((a) => a !== '—').join(' · ') || '—'
  // Pick the first non-null uniform / duty start (cluster sites are
  // typically the same company so these usually match).
  const uniform = cluster.map((d) => d.uniform_type).find((u) => !!u) ?? '—'
  const dutyStart = cluster.map((d) => d.duty_ds_start).find((d) => !!d) ?? '—'
  const dcLine = dcName ? `${dcName} - ${dcContact ?? '—'}` : '—'
  return [
    `${names} - ${contactLine}`,
    addressLine,
    dcLine,
    `Uniform: ${uniform}`,
    `Start Duty Time: ${dutyStart}`,
  ].join('\n')
}

export default function SupervisorRowActions({
  employeeId, supervisorName, supervisorContact, cluster,
}: Props) {
  const [copied, setCopied] = useState(false)
  const flashTimer = useResetTimer()

  async function onCopy() {
    try {
      await navigator.clipboard.writeText(buildClipboardText(cluster, supervisorName, supervisorContact))
      setCopied(true)
      flashTimer.after(() => setCopied(false), 2000)
    } catch {
      alert('Copy failed. Your browser may not allow clipboard access.')
    }
  }

  const detIds = cluster.map((d) => d.id).join(',')
  const printHref = detIds
    ? `/dashboard/admin/human-resources/employees/${employeeId}/promotion-order?dets=${detIds}&print=1`
    : `/dashboard/admin/human-resources/employees/${employeeId}/promotion-order?print=1`

  return (
    <div className="flex justify-end gap-1.5">
      <Link
        href={`/dashboard/supervisors-portal/roster?view=${employeeId}`}
        className={cn('px-2 py-0.5 bg-blue-600 text-white rounded text-xs hover:bg-blue-700 inline-flex items-center', TAP_MD)}
      >
        View
      </Link>

      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <button
            type="button"
            aria-label={`${supervisorName ?? 'Supervisor'} actions`}
            className={cn('px-2 py-0.5 bg-gray-100 text-gray-700 rounded text-xs hover:bg-gray-200 inline-flex items-center gap-1', TAP_MD)}
          >
            Action
            <MoreHorizontal className="w-3 h-3" />
          </button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-56">
          <DropdownMenuItem asChild>
            {/* tap-ok: DropdownMenuItem asChild merges flex items-center + TAP_MD onto this <a> via Radix Slot — verified in components/ui/dropdown-menu.tsx */}
            <a href={printHref} target="_blank" rel="noreferrer">
              <Printer className="w-3.5 h-3.5 mr-2" />
              Print Promotion Order
            </a>
          </DropdownMenuItem>
          <DropdownMenuItem onClick={onCopy}>
            {copied ? (
              <>
                <CheckCircle2 className="w-3.5 h-3.5 mr-2 text-green-600" />
                Copied!
              </>
            ) : (
              <>
                <Copy className="w-3.5 h-3.5 mr-2" />
                Copy Detachment Details
              </>
            )}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  )
}
