'use client'

// Per-row `⋯` Actions menu for Guard-Request cards. Mirrors MovementRowActions
// in shape, but dispatches transitions through the client-provided `dispatch`
// (which routes via the shell's onTransition + FlagWithReasonDialog, i.e. the
// transitionStatus state machine — no direct guard_requests write).
import { useState } from 'react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { useResetTimer } from '@/lib/hooks/use-reset-timer'
import Link from 'next/link'
import { MoreHorizontal, CheckCheck, Flag, RotateCcw, X, Copy, CheckCircle2, Eye } from 'lucide-react'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { getRequestRowActionItems } from '@/lib/guard-requests/row-actions-items'
import { fmtDateRange } from '@/lib/movements/format'
import { REQUEST_TYPE_LABEL } from '@/lib/guard-requests/types'
import type { GuardRequestQueueRow } from './guard-request-config'
import { TAP_MD } from '@/lib/ui/tap-target'

const ICON: Record<string, React.ComponentType<{ className?: string }>> = {
  approved: CheckCheck,
  flagged: Flag,
  pending: RotateCcw,
  cancelled: X,
  view: Eye,
  copy: Copy,
}

export default function GuardRequestRowActions({
  row,
  dispatch,
  canEdit = false,
}: {
  row: GuardRequestQueueRow
  /** Route a transition through the client's onTransition + reason dialog. */
  dispatch: (rowId: string, from: string, to: string) => void
  /** Deployment-section edit right (classification axis). Defaults to false so
   *  a missing prop fails closed — the transition items are dropped and only
   *  the read-only meta items (View / Copy details) remain. */
  canEdit?: boolean
}) {
  const [copied, setCopied] = useState(false)
  const flashTimer = useResetTimer()
  const items = getRequestRowActionItems({ status: row.status })
  const detailHref = `/dashboard/admin/deployment/guard-request/${row.id}`

  async function handleCopy() {
    const text = [
      `Type: ${REQUEST_TYPE_LABEL[row.request_type]}`,
      `Name: ${row.guard_full_name}`,
      `Detachment: ${row.detachment_name ?? '—'}`,
      `Dates: ${fmtDateRange(row.start_date ?? null, row.end_date ?? null)}`,
      `Reason: ${row.reason?.trim() ? row.reason.trim() : '—'}`,
      `Submitted by: ${row.submitted_by_name ?? '—'}`,
    ].join('\n')
    try {
      await navigator.clipboard.writeText(text)
      setCopied(true)
      flashTimer.after(() => setCopied(false), 2000)
    } catch {
      toast.error('Copy failed. Your browser may not allow clipboard access.')
    }
  }

  const transitions = canEdit ? items.filter((i) => i.group === 'transition') : []
  const meta = items.filter((i) => i.group === 'meta')

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button type="button" variant="outline" size="sm" aria-label="Request actions" className={TAP_MD}>
          Action
          <MoreHorizontal aria-hidden="true" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-52">
        {transitions.map((item) => {
          const Icon = ICON[item.key]
          return (
            <DropdownMenuItem
              key={item.key}
              onClick={() => dispatch(row.id, row.status, item.key)}
              className={item.kind === 'danger' ? 'text-red-600 focus:text-red-700 focus:bg-red-50' : ''}
            >
              {Icon && <Icon className="w-3.5 h-3.5 mr-2" />}
              {item.label}
            </DropdownMenuItem>
          )
        })}
        {transitions.length > 0 && <DropdownMenuSeparator />}
        {meta.map((item) =>
          item.key === 'view' ? (
            <DropdownMenuItem key="view" asChild>
              {/* tap-ok: asChild pair — the wrapping DropdownMenuItem primitive already carries TAP_MD + flex, merged onto this Link via Radix Slot */}
              <Link href={detailHref}>
                <Eye className="w-3.5 h-3.5 mr-2" />
                {item.label}
              </Link>
            </DropdownMenuItem>
          ) : (
            <DropdownMenuItem key="copy" onClick={() => void handleCopy()}>
              {copied ? (
                <>
                  <CheckCircle2 className="w-3.5 h-3.5 mr-2 text-success-fg" />
                  Copied!
                </>
              ) : (
                <>
                  <Copy className="w-3.5 h-3.5 mr-2" />
                  {item.label}
                </>
              )}
            </DropdownMenuItem>
          ),
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
