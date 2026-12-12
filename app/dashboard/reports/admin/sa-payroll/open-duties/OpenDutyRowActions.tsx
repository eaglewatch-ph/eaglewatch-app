'use client'

// app/dashboard/reports/admin/sa-payroll/open-duties/OpenDutyRowActions.tsx
//
// Per-row `⋯` menu on the Open duties table, modelled on SaPayrollRowActions: a NAMED trigger
// (`<SA> — <kind> actions`, the #1356 convention), links into the sound-off / the SA's payroll / the DMC, and a
// reminder, and (for a viewer who may correct this SA) a Fix item. Links into `reports-sa` pages render only for a viewer
// who may open them (`canOpenSaPages`).
//
// Fix only REPORTS the pick (`onFix`): the dialog is mounted ONCE by OpenDutiesClient, outside the table, because a fixed overlay
// inside a <tr> / a transformed or overflow-clipped menu breaks. The menu must not hand focus back to its trigger after a Fix pick
// (Radix does that on close), or it would steal focus from the dialog that is opening.

import { useRef, useTransition } from 'react'
import Link from 'next/link'
import { MoreHorizontal, Eye, FileText, ClipboardList, BellRing, BellOff, Wrench } from 'lucide-react'
import { toast } from 'sonner'
import { cn } from '@/lib/utils'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { TAP_MD } from '@/lib/ui/tap-target'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { OPEN_DUTY_KIND_LABEL, type OpenDutyKind } from '@/lib/sa-payroll/open-duty-shared'
import type { OpenDutyViewRow } from './open-duty-view'
import { nudgeSaAllOwed } from '../queue-actions'
import { DETAIL_BASE } from '../queue-config'
import { saPayrollHref } from '@/lib/sa-payroll/hrefs'
import { waitingRequestHref } from '@/lib/sa-payroll/corrections/waiting-links'
import { actionFailureText } from '@/lib/ui/failure-text'

/** Fix is off while an SA's request for the same sound-off waits (the server refuses with alreadyWaiting too). */
export const FIX_REQUEST_WAITING_TITLE = 'A request is waiting — decide it on the Corrections tab'
export const NO_SA_ACCESS_TITLE = "Your admin role can't open Security Assistant reports"
/** A reminder chases the 12 most recent FINISHED periods (nudgeSaAllOwed), so a duty outside that reach is not remindable — say why. */
export const REMIND_GAP_TEXT = {
  current_period: "Can't remind: this duty is in the current period — reminders cover finished periods only",
  older_than_reach: "Can't remind: older than the 12 finished periods a reminder covers",
} as const

export default function OpenDutyRowActions({
  saId, saName, soundoffId, kind, periodId, dmcId, canOpenSaPages, canNudge, reminderCovered, reminderGap, canFix, pendingCorrectionId, onFix,
}: {
  saId: string
  saName: string
  soundoffId: string
  kind: OpenDutyKind
  /** The first period the duty blocks (the payroll page opens on it). */
  periodId: string
  dmcId: string | null
  /** May this viewer open `reports-sa` pages (the sound-off view AND the SA payroll page)? */
  canOpenSaPages: boolean
  canNudge: boolean
  /** Does a reminder chase at least one period THIS duty blocks? (per row — another row of the same SA may be covered) */
  reminderCovered: boolean
  /** Why not, when it doesn't. */
  reminderGap: OpenDutyViewRow['reminderGap']
  /** correctionControlsVisible for this row's SA, computed on the server (admin tier + reports-admin edit + not their own record). */
  canFix: boolean
  /** The waiting SA correction request for THIS sound-off, if any: disables Fix and adds "Review waiting request". */
  pendingCorrectionId: string | null
  /** Open the Fix dialog for this row; `opener` is this menu's trigger, so the host can return focus to it when the dialog closes. */
  onFix: (opener: HTMLElement | null) => void
}) {
  const [isPending, startTransition] = useTransition()
  const triggerRef = useRef<HTMLButtonElement>(null)
  const fixPicked = useRef(false)

  function remind() {
    startTransition(async () => {
      try {
        const res = await nudgeSaAllOwed(saId)
        if (res.ok) toast.success(`${saName}: ${res.message}`)
        else toast.error(`${saName}: ${res.error}`, { duration: 6000 })
      } catch (e) {
        // Server actions REJECT (e.g. a deploy invalidated this tab's action ids). Uncaught inside a transition, the throw
        // reaches the error boundary and replaces the whole page: say it failed in fixed words, never the exception text.
        addBreadcrumbLazy('action.rejected', 'sa-payroll:remind-sa')
        toast.error(actionFailureText(e, 'Reminder failed — check your connection and try again. It may already have been sent.'), { duration: 6000 })
      }
    })
  }

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          ref={triggerRef}
          type="button"
          aria-label={`${saName} — ${OPEN_DUTY_KIND_LABEL[kind]} actions`}
          disabled={isPending}
          className={cn('inline-flex items-center gap-1 rounded bg-gray-100 px-2 py-0.5 text-xs text-gray-700 hover:bg-gray-200 disabled:opacity-50', TAP_MD)}
        >
          <MoreHorizontal className="h-4 w-4" aria-hidden="true" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="end"
        className="w-72"
        onCloseAutoFocus={(e) => {
          if (fixPicked.current) { e.preventDefault(); fixPicked.current = false }
        }}
      >
        {canOpenSaPages && (
          <DropdownMenuItem asChild>
            {/* tap-ok: DropdownMenuItem asChild — the primitive merges its own flex box + TAP_MD onto this Link (components/ui/dropdown-menu.tsx) */}
            <Link href={`/dashboard/reports/securityassistant/soundoff/${soundoffId}`}>
              <Eye className="h-4 w-4" aria-hidden="true" />
              Open sound-off
            </Link>
          </DropdownMenuItem>
        )}
        {canOpenSaPages ? (
          <DropdownMenuItem asChild>
            {/* tap-ok: DropdownMenuItem asChild — same primitive */}
            <Link href={saPayrollHref('payroll', { sa: saId, period: periodId })}>
              <ClipboardList className="h-4 w-4" aria-hidden="true" />
              Open this SA&apos;s payroll
            </Link>
          </DropdownMenuItem>
        ) : (
          <div title={NO_SA_ACCESS_TITLE}>
            <DropdownMenuItem disabled>
              <ClipboardList className="h-4 w-4" aria-hidden="true" />
              Open this SA&apos;s payroll
            </DropdownMenuItem>
          </div>
        )}
        {dmcId && (
          <DropdownMenuItem asChild>
            {/* tap-ok: DropdownMenuItem asChild — same primitive. reports-admin page: needs no extra gate */}
            <Link href={`${DETAIL_BASE}/${dmcId}`}>
              <FileText className="h-4 w-4" aria-hidden="true" />
              Open the DMC
            </Link>
          </DropdownMenuItem>
        )}
        {(canFix || pendingCorrectionId) && <DropdownMenuSeparator />}
        {canFix && (pendingCorrectionId ? (
          <div title={FIX_REQUEST_WAITING_TITLE}>
            <DropdownMenuItem disabled>
              <Wrench className="h-4 w-4" aria-hidden="true" />
              Fix this sound-off
            </DropdownMenuItem>
          </div>
        ) : (
          <DropdownMenuItem onSelect={() => { fixPicked.current = true; onFix(triggerRef.current) }}>
            <Wrench className="h-4 w-4 text-amber-600" aria-hidden="true" />
            Fix this sound-off
          </DropdownMenuItem>
        ))}
        {pendingCorrectionId && (
          <DropdownMenuItem asChild>
            {/* tap-ok: DropdownMenuItem asChild — same primitive. Corrections is a reports-admin page: needs no reports-sa gate */}
            <Link href={waitingRequestHref(pendingCorrectionId)}>
              <ClipboardList className="h-4 w-4 text-blue-600" aria-hidden="true" />
              Review waiting request
            </Link>
          </DropdownMenuItem>
        )}
        {canNudge && (
          <>
            <DropdownMenuSeparator />
            {reminderCovered ? (
              <DropdownMenuItem onSelect={remind} disabled={isPending}>
                <BellRing className="h-4 w-4 text-blue-600" aria-hidden="true" />
                {isPending ? 'Sending…' : 'Remind this SA'}
              </DropdownMenuItem>
            ) : (
              <DropdownMenuItem disabled className="items-start whitespace-normal">
                <BellOff className="mt-0.5 h-4 w-4" aria-hidden="true" />
                {REMIND_GAP_TEXT[reminderGap ?? 'older_than_reach']}
              </DropdownMenuItem>
            )}
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
