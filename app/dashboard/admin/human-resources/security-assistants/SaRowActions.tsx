'use client'

import Link from 'next/link'
import { useState } from 'react'
import { toast } from 'sonner'
import { useResetTimer } from '@/lib/hooks/use-reset-timer'
import { MoreHorizontal, Copy, Printer, CheckCircle2 } from 'lucide-react'
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'

export interface BlockDetachment {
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
  saName: string | null
  saContact: string | null
  /** All detachments in this row block (all sub-cities the SA covers in this section). */
  block: BlockDetachment[]
}

function formatAddress(d: BlockDetachment): string {
  const parts = [d.address_1, d.address_2, d.city].filter(Boolean)
  return parts.length > 0 ? parts.join(', ') : '—'
}

function buildClipboardText(
  block: BlockDetachment[],
  saName: string | null,
  saContact: string | null,
): string {
  const names = block.map((d) => d.name).join(' / ')
  const contacts = Array.from(new Set(block.map((d) => d.contact_number).filter(Boolean))) as string[]
  const contactLine = contacts.length > 0 ? contacts.join(' · ') : '—'
  const addressLine = block.map(formatAddress).filter((a) => a !== '—').join(' · ') || '—'
  const uniform = block.map((d) => d.uniform_type).find((u) => !!u) ?? '—'
  const dutyStart = block.map((d) => d.duty_ds_start).find((d) => !!d) ?? '—'
  const saLine = saName ? `${saName} - ${saContact ?? '—'}` : '—'
  return [
    `${names} - ${contactLine}`,
    addressLine,
    `SA: ${saLine}`,
    `Uniform: ${uniform}`,
    `Start Duty Time: ${dutyStart}`,
  ].join('\n')
}

export default function SaRowActions({
  employeeId, saName, saContact, block,
}: Props) {
  const [copied, setCopied] = useState(false)
  const flashTimer = useResetTimer()

  async function onCopy() {
    try {
      await navigator.clipboard.writeText(buildClipboardText(block, saName, saContact))
      setCopied(true)
      flashTimer.after(() => setCopied(false), 2000)
    } catch {
      toast.error('Copy failed. Your browser may not allow clipboard access.')
    }
  }

  const detIds = block.map((d) => d.id).join(',')
  const printHref = detIds
    ? `/dashboard/admin/human-resources/employees/${employeeId}/promotion-order?dets=${detIds}&print=1`
    : `/dashboard/admin/human-resources/employees/${employeeId}/promotion-order?print=1`

  return (
    <div className="flex justify-end gap-1.5">
      <Link
        href={`/dashboard/admin/human-resources/employees/${employeeId}`}
        className={cn('px-2 py-0.5 bg-blue-600 text-white rounded text-xs hover:bg-blue-700 inline-flex items-center', TAP_MD)}
      >
        View
      </Link>

      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <button
            type="button"
            aria-label={`${saName ?? 'Security assistant'} actions`}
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
