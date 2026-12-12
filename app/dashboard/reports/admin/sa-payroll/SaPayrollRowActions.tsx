'use client'

// app/dashboard/reports/admin/sa-payroll/SaPayrollRowActions.tsx
//
// Per-row `⋯` menu on the SA Payroll Approval queue. Mirrors
// GuardRequestRowActions in shape: decisions are routed through the caller's
// `dispatch` (the shell's onTransition + FlagWithReasonDialog) so the list and
// the inline status pill share ONE write path, and the menu never writes itself.
//
// The one exception is Nudge, which is not a status transition at all — it sends
// the SA a reminder and leaves the DMC untouched — so it calls its own action and
// reports the outcome as a toast.

import { useTransition } from 'react'
import Link from 'next/link'
import { MoreHorizontal, CheckCheck, Ban, Undo2, BellRing, Eye } from 'lucide-react'
import { toast } from 'sonner'
import { cn } from '@/lib/utils'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import { TAP_MD } from '@/lib/ui/tap-target'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { nudgeSaAboutDmc } from './queue-actions'
import { DETAIL_BASE, type SaPayrollRow } from './queue-config'
import { actionFailureText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'

export default function SaPayrollRowActions({
  row,
  dispatch,
  canReview,
}: {
  row: SaPayrollRow
  /** Route a decision through the client's onTransition + reason dialog. */
  dispatch: (rowId: string, from: string, to: string) => void
  canReview: boolean
}) {
  const safeRefresh = useSafeRefresh()
  const [isPending, startTransition] = useTransition()
  const submitted = row.submitted_at !== null

  function nudge() {
    startTransition(async () => {
      try {
        const res = await nudgeSaAboutDmc(row.id)
        // The server answered: a stale connection-lost toast goes, and a recovery refresh owed by an earlier rejected nudge still runs (a nudge revalidates nothing).
        if (noteServerReached()) void safeRefresh()
        if (res.ok) toast.success(res.message)
        else toast.error(res.error, { duration: 6000 })
      } catch (e) {
        // Rejected action (stale action ids after a deploy, dropped connection): fixed words, never the exception text. An
        // uncaught throw here reaches the error boundary and replaces the whole queue page.
        addBreadcrumbLazy('action.rejected', 'sa-payroll:queue-nudge')
        toast.error(actionFailureText(e, 'Reminder failed — check your connection and try again. It may already have been sent.'), { duration: 6000 })
        if (!isSignedOutRejection(e)) void safeRefresh()
      }
    })
  }

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          aria-label="DMC actions"
          disabled={isPending}
          className={cn('inline-flex items-center gap-1 rounded bg-gray-100 px-2 py-0.5 text-xs text-gray-700 hover:bg-gray-200 disabled:opacity-50', TAP_MD)}
        >
          <MoreHorizontal className="h-4 w-4" aria-hidden="true" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-56">
        <DropdownMenuItem asChild>
          {/* tap-ok: DropdownMenuItem asChild — the primitive merges its own flex box + TAP_MD onto this Link (verified in components/ui/dropdown-menu.tsx:88) */}
          <Link href={`${DETAIL_BASE}/${row.id}`}>
            <Eye className="h-4 w-4" aria-hidden="true" />
            {row.queue_status === 'pending' ? 'Review the grid' : 'Open the DMC'}
          </Link>
        </DropdownMenuItem>

        {/* Decisions only for a SUBMITTED DMC. A draft has no computed hours, so
            approving one would stamp a 0-hour sheet as payable — the server
            rejects it too; hiding it here keeps the menu honest. */}
        {canReview && submitted && row.queue_status !== 'approved' && (
          <DropdownMenuItem onSelect={() => dispatch(row.id, row.queue_status, 'approved')}>
            <CheckCheck className="h-4 w-4 text-green-600" aria-hidden="true" />
            Approve
          </DropdownMenuItem>
        )}
        {canReview && submitted && row.queue_status !== 'denied' && (
          <DropdownMenuItem onSelect={() => dispatch(row.id, row.queue_status, 'denied')}>
            <Ban className="h-4 w-4 text-rose-600" aria-hidden="true" />
            Deny (reason required)
          </DropdownMenuItem>
        )}
        {canReview && submitted && (
          <DropdownMenuItem onSelect={() => dispatch(row.id, row.queue_status, 'draft')}>
            <Undo2 className="h-4 w-4 text-amber-600" aria-hidden="true" />
            Send back for correction
          </DropdownMenuItem>
        )}

        {!submitted && (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuItem onSelect={nudge} disabled={isPending}>
              <BellRing className="h-4 w-4 text-blue-600" aria-hidden="true" />
              {isPending ? 'Sending…' : 'Nudge the SA'}
            </DropdownMenuItem>
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
