'use client'

// app/dashboard/admin/deployment/guard-request/[id]/DetailHeader.tsx
//
// Top of the admin detail page: the guard's name as the page's h1 (shared
// PageHeading), the request type + status chips, ONE navy main action by status
// (Pending: Approve; Flagged: Return to Pending; Approved and due: Start now)
// and an "Action ···" menu for the rest (Send back for changes, Cancel request).
// Opens the ActionConfirmDialog for whichever action the admin picks.
//
// `initialAction` lets the queue table deep-link straight into an open
// dialog (e.g. ?action=approve forces the Approve dialog open on mount).

import { useEffect, useState, useTransition } from 'react'
import { noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import { toast } from 'sonner'
import ConfirmActionDialog from '@/components/ConfirmActionDialog'
import { isNextRedirect } from '@/lib/offline/queue-handlers'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { actionFailureText, maybeDoneText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'
import ActionConfirmDialog from './ActionConfirmDialog'
import { materializeNow } from '../actions'
import { BackLink } from '@/components/nav/BackLink'
import { PageHeading } from '@/components/ui/page-heading'
import { Button } from '@/components/ui/button'
import { StatusChip, type StatusTone } from '@/components/ui/status-chip'
import RowMenu, { type RowMenuItem } from '@/components/admin/list/RowMenu'
import { TAP_MD } from '@/lib/ui/tap-target'
import { REQUEST_TYPE_LABEL, type RequestType } from '@/lib/guard-requests/types'

type Request = {
  id: string
  request_type: string
  status: string
  request_letter_url: string | null
  proof_ticket_url: string | null
  detachment_id: string
  employees?: { full_name: string | null; guard_code: string | null } | null
  detachments?: { name: string | null; area: string | null } | null
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  [k: string]: any
}

export default function DetailHeader({
  request,
  initialAction,
  canEdit = false,
  canMaterialize,
}: {
  request: Request
  initialAction: 'approve' | 'flag' | 'cancel' | 'unflag' | null
  /** Deployment-section edit right (classification axis), computed server-side
   *  in page.tsx. Defaults to false so a missing prop fails closed. */
  canEdit?: boolean
  /** Whether "Start now" should render — the approved row is due
   *  (start_date <= today PHT) and the overnight job hasn't started it
   *  yet. Server-computed (todayPHT()) in page.tsx — never derive it from
   *  the device clock here, or the server HTML and the device clock can
   *  disagree and fail hydration. */
  canMaterialize: boolean
}) {
  const safeRefresh = useSafeRefresh()
  const [dialog, setDialog] = useState<null | 'approve' | 'flag' | 'cancel' | 'unflag'>(null)
  const [materializeOpen, setMaterializeOpen] = useState(false)
  const [materializing, startMaterialize] = useTransition()

  // Open the dialog requested via ?action=... on first mount (e.g. when
  // the user clicked "Flag" or "Cancel" in the queue table). A read-only
  // viewer never gets the dialog, even via a hand-typed deep link — the
  // dialog's own confirm would just bounce off the server gate.
  useEffect(() => {
    if (initialAction && canEdit) setDialog(initialAction)
  }, [initialAction, canEdit])

  function onMaterialize() {
    // Fail closed — the button is disabled for a read-only viewer, this is the
    // backstop (materializeNow itself re-checks requireSectionEdit).
    if (!canEdit) return
    setMaterializeOpen(true)
  }

  function runMaterialize() {
    if (!canEdit) return
    startMaterialize(async () => {
      try {
        const result = await materializeNow({ request_id: request.id })
        // The ok path repaints below; a returned error wrote nothing, so only a refresh an earlier rejected attempt owed runs.
        const owed = noteServerReached()
        if (!result.ok) {
          toast.error(result.error ?? 'Could not start the request')
          if (owed) await safeRefresh()
          return
        }
        toast.success('Request started')
        await safeRefresh()
      } catch (e) {
        if (isNextRedirect(e)) return
        addBreadcrumbLazy('action.rejected', 'guard-request:materialize')
        // The call itself rejected (network drop, deploy): the request may already be started. The header
        // reads `request` from props, so one refresh shows the truth.
        toast.error(actionFailureText(e, maybeDoneText('Start', 'started')))
        if (!isSignedOutRejection(e)) await safeRefresh() // inside the transition: the confirm dialog stays locked until the refresh is decided
      } finally {
        setMaterializeOpen(false)
      }
    })
  }

  const guard = request.employees?.full_name ?? '(unnamed)'
  const status = STATUS_CHIP[request.status] ?? { tone: 'neutral' as const, label: String(request.status) }

  // One main action by status; everything else the admin can do sits in the menu.
  let main: { label: string; onClick: () => void; busy?: boolean; title?: string } | null = null
  if (request.status === 'pending') main = { label: 'Approve', onClick: () => setDialog('approve') }
  else if (request.status === 'flagged') main = { label: 'Return to Pending', onClick: () => setDialog('unflag') }
  else if (canMaterialize) {
    main = {
      label: 'Start now',
      onClick: onMaterialize,
      busy: materializing,
      title: 'Already approved — the overnight job starts this at 00:00 PHT. Start it now instead.',
    }
  }
  const menu: RowMenuItem[] = []
  if (request.status === 'pending') menu.push({ key: 'flag', label: 'Send back for changes', onSelect: () => setDialog('flag') })
  if (request.status !== 'cancelled') menu.push({ key: 'cancel', label: 'Cancel request', onSelect: () => setDialog('cancel') })

  return (
    <div className="space-y-2">
      <BackLink href="/dashboard/admin/deployment/guard-request">Back to queue</BackLink>
      <PageHeading
        title={guard}
        caption={
          <span className="flex flex-wrap items-center gap-2">
            <StatusChip tone="neutral">{REQUEST_TYPE_LABEL[request.request_type as RequestType] ?? String(request.request_type).replace(/_/g, ' ')}</StatusChip>
            <StatusChip tone={status.tone} icon={status.icon}>{status.label}</StatusChip>
            {!canEdit && <span>Read-only access for your classification.</span>}
          </span>
        }
        action={
          main && (
            <Button
              type="button"
              className={TAP_MD}
              onClick={main.onClick}
              disabled={!canEdit || main.busy}
              title={main.title}
            >
              {main.busy ? 'Starting…' : main.label}
            </Button>
          )
        }
        secondary={<RowMenu who={guard} items={menu} disabled={!canEdit} />}
      />
      {dialog && (
        <ActionConfirmDialog
          action={dialog}
          request={request}
          onClose={() => setDialog(null)}
        />
      )}
      <ConfirmActionDialog
        open={materializeOpen}
        onOpenChange={setMaterializeOpen}
        title="Start this request now?"
        description="This changes the guard’s status and creates a movement record. Normally the overnight job does this at midnight PHT."
        confirmLabel="Start request"
        pendingLabel="Starting…"
        pending={materializing}
        onConfirm={runMaterialize}
      />
    </div>
  )
}

const STATUS_CHIP: Record<string, { tone: StatusTone; icon?: 'waiting' | 'attention'; label: string }> = {
  pending: { tone: 'warning', label: 'Pending' },
  flagged: { tone: 'warning', icon: 'attention', label: 'Flagged' },
  approved: { tone: 'success', label: 'Approved' },
  cancelled: { tone: 'neutral', label: 'Cancelled' },
}
