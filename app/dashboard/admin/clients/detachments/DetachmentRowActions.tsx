'use client'

import Link from 'next/link'
import { useEffect, useRef, useState, useTransition } from 'react'
import { useResetTimer } from '@/lib/hooks/use-reset-timer'
import { MoreHorizontal, Copy, FileText, Trash2, CheckCircle2, Users, PanelRightOpen, ClipboardList, GitMerge } from 'lucide-react'
import DetachmentCommandDrawer from './DetachmentCommandDrawer'
import {
  Dialog, DialogContent, DialogHeader, DialogTitle,
} from '@/components/ui/dialog'
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem,
  DropdownMenuSeparator, DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { toast } from 'sonner'
import ConfirmActionDialog from '@/components/ConfirmActionDialog'
import { isNextRedirect } from '@/lib/offline/queue-handlers'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { actionFailureText, maybeDoneText } from '@/lib/ui/failure-text'
import { deleteDetachment, updateDetachmentStatus } from './actions'
import TerminationDateDialog from './TerminationDateDialog'
import MergeDetachmentDialog from './MergeDetachmentDialog'
import { showStatusChangedToast } from './status-undo-toast'
import { useToday } from '@/lib/datetime/today-context'
import { summarizeBlockers } from '@/lib/detachments/delete-guard'
import { TERMINATION_COPY } from '@/lib/detachments/termination'
import { formatAddress, buildClipboardText } from './detachment-clipboard'
import { cn } from '@/lib/utils'
import type { DetachmentStatus } from '@/types/master-lists'
import { TAP_MD, TAP_ICON_MD } from '@/lib/ui/tap-target'
import { noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import { isSignedOutRejection } from '@/lib/auth/signed-out'

interface DetachmentSummary {
  id: string
  detachment_id: string | null
  name: string
  status: string
  contact_number: string | null
  email: string | null
  address_1: string | null
  address_2: string | null
  city: string
  area: string | null
  uniform_type: string | null
  duty_ds_start: string | null
  start_date: string | null
  end_date: string | null
}

interface Props {
  detachment: DetachmentSummary
  clientName: string | null
  dcName: string | null
  dcContact: string | null
  /**
   * All detachment IDs that share a Supervisor / SA with this one
   * (always includes this detachment's own id). When length > 1, the
   * "View Roster" link uses ?dets=… so the supervisors-portal roster
   * opens in combined mode across the cluster.
   */
  rosterClusterIds: string[]
  /** When false (read-only admin), the mutating Edit + Delete entries are
   *  hidden. View / View IDOF / View Roster / Copy stay visible. */
  canEdit: boolean
  /** Deployment-section access — gates the command drawer's deployment
   *  quick-actions (Movements / Requests / Build roster). */
  canRoster: boolean
  /** Deployment EDIT — gates the drawer's "File movement"; a viewer's "File request" opens locked to requests. */
  canFileMovement?: boolean
  /** Super Admin only (owner decision 2026-12-15): shows "Merge into another store…" and the merge offer when a delete is refused.
   *  The server action enforces it again; a Clients-edit section admin never gets it. */
  canMerge?: boolean
}


export default function DetachmentRowActions({ detachment: d, clientName, dcName, dcContact, rosterClusterIds, canEdit, canRoster, canFileMovement = false, canMerge = false }: Props) {
  const safeRefresh = useSafeRefresh()
  const clusterSize = rosterClusterIds.length
  const rosterHref = clusterSize > 1
    ? `/dashboard/supervisors-portal/roster?dets=${rosterClusterIds.join(',')}`
    : `/dashboard/supervisors-portal/roster?det=${d.id}`
  const [viewOpen, setViewOpen] = useState(false)
  const [drawerOpen, setDrawerOpen] = useState(false)
  // The drawer opens programmatically (no Radix Trigger), so Radix has no node
  // to restore focus to on close — return it to the icon button ourselves for
  // keyboard users (the Actions-menu item unmounts, so the icon is the stable home).
  const drawerTriggerRef = useRef<HTMLButtonElement>(null)
  const [copied, setCopied] = useState(false)
  const flashTimer = useResetTimer()
  // The delete dialog owns its transition; "Set to Terminated" runs through TerminationDateDialog's own busy state.
  const [deleteOpen, setDeleteOpen] = useState(false)
  const [isDeleting, delTransition] = useTransition()
  const [mergeOpen, setMergeOpen] = useState(false)
  const today = useToday()
  const [terminateOpen, setTerminateOpen] = useState(false)
  const [terminateBusy, setTerminateBusy] = useState(false)
  const [terminateError, setTerminateError] = useState<string | null>(null)
  // A refresh owed while the Terminate dialog is open (fresh props must not wipe the typed date) waits for the close: skipIf is read live when the
  // probe settles, and the owed flag is cleared only by a refresh that actually ran.
  const terminateOpenRef = useRef(false)
  const refreshOwedRef = useRef(false)
  const settleOwedRefresh = () => {
    refreshOwedRef.current = true
    void safeRefresh({ skipIf: () => terminateOpenRef.current, onRefreshed: () => { refreshOwedRef.current = false } })
  }
  useEffect(() => {
    terminateOpenRef.current = terminateOpen
    if (!terminateOpen && refreshOwedRef.current) {
      void safeRefresh({ skipIf: () => terminateOpenRef.current, onRefreshed: () => { refreshOwedRef.current = false } })
    }
  }, [terminateOpen, safeRefresh])

  async function onTerminate(endDate: string) {
    setTerminateBusy(true); setTerminateError(null)
    try {
      const r = await updateDetachmentStatus(d.id, 'terminated', { endDate, expectedStatus: d.status as DetachmentStatus })
      // The server answered. updateDetachmentStatus revalidates nothing (every caller refreshes): the ok path and the stale refusal repaint below,
      // so a refresh owed by an earlier rejected call only needs to run for the other returned errors.
      const refreshOwed = noteServerReached()
      if (!r.ok) {
        // Stale row: this menu is showing a status another admin already changed — refresh so it self-heals
        // (same rule as StatusDropdown; the error stays in the dialog, other errors leave the page alone unless a refresh was owed).
        if (r.error === TERMINATION_COPY.stale) { refreshOwedRef.current = false; void safeRefresh() }
        else if (refreshOwed) settleOwedRefresh() // the dialog stays open with the error: the refresh waits for its close
        setTerminateError(r.error); return
      }
      setTerminateOpen(false)
      refreshOwedRef.current = false // the refresh below covers any refresh owed
      showStatusChangedToast(`“${d.name}” set to Terminated`, r.undoToken, () => void safeRefresh())
      void safeRefresh()
    } catch (err) {
      if (isNextRedirect(err)) return // navigating away — no toast
      addBreadcrumbLazy('action.rejected', 'detachments:terminate')
      // The call itself rejected (network drop, deploy, a thrown gate denial): the termination may have landed with
      // only the response lost. A refresh (through the reachability probe) re-reads the row (this menu reads `detachment` from props), so it
      // shows Terminated if it landed and the old status if it did not. The dialog is closed: nothing typed is at risk.
      toast.error(actionFailureText(err, maybeDoneText('Termination', 'recorded')))
      setTerminateOpen(false)
      if (!isSignedOutRejection(err)) settleOwedRefresh() // reads the live open flag when the probe settles, so a dialog reopened meanwhile is not refreshed under
    } finally {
      setTerminateBusy(false)
    }
  }

  async function onCopy() {
    try {
      await navigator.clipboard.writeText(buildClipboardText(d, dcName, dcContact))
      setCopied(true)
      flashTimer.after(() => setCopied(false), 2000)
    } catch {
      toast.error('Copy failed — your browser may not allow clipboard access')
    }
  }

  function runDelete() {
    delTransition(async () => {
      try {
        const res = await deleteDetachment(d.id)
        // deleteDetachment revalidates nothing: ok repaints below (after a result); every other result owes the refresh of an earlier rejection.
        const refreshOwed = noteServerReached()
        if (res.ok) {
          toast.success(`Deleted “${d.name}”`)
          void safeRefresh() // deleteDetachment revalidates nothing by design (one render per click)
          return
        }
        if (refreshOwed) void safeRefresh()
        // Blocked by dependent records: explain, and offer Terminate inline
        // (the app retires used detachments via status, keeping their history).
        if (res.blockers && res.blockers.length > 0) {
          toast.error(res.error, {
            description: `Linked records: ${summarizeBlockers(res.blockers)}.`,
            duration: 12000,
            action:
              d.status === 'terminated'
                ? undefined
                : {
                    label: 'Set to Terminated',
                    // A termination needs a date: open the dialog (never a direct status write).
                    onClick: () => { setTerminateError(null); setTerminateOpen(true) },
                  },
            // A duplicate store with records: a Super Admin can merge it into the one to keep instead.
            cancel: canMerge ? { label: 'Merge into another store instead', onClick: () => setMergeOpen(true) } : undefined,
          })
          return
        }
        toast.error(res.error)
      } catch (e) {
        if (isNextRedirect(e)) return // navigating away — no toast
        addBreadcrumbLazy('action.rejected', 'detachments:delete')
        // The call itself rejected: the delete may have landed with only the response lost. Refresh once so the
        // list shows the truth (deleteDetachment revalidates nothing by design, so nothing else will). Awaited inside the transition so the
        // dialog's lock holds until it settles.
        toast.error(actionFailureText(e, maybeDoneText('Delete', 'deleted')))
        if (!isSignedOutRejection(e)) await safeRefresh()
      } finally {
        setDeleteOpen(false)
      }
    })
  }

  return (
    <div className="flex justify-end gap-1.5">
      <button
        ref={drawerTriggerRef}
        type="button"
        onClick={() => setDrawerOpen(true)}
        aria-label="Open command center"
        title="Command center"
        className={cn(TAP_ICON_MD, 'px-1.5 py-0.5 bg-indigo-50 text-indigo-700 rounded text-xs hover:bg-indigo-100 inline-flex items-center justify-center')}
      >
        <PanelRightOpen className="w-3.5 h-3.5" />
      </button>

      {canEdit && (
        <Link
          href={`/dashboard/admin/clients/detachments/${d.id}`}
          className={cn(TAP_MD, 'inline-flex items-center justify-center px-2 py-0.5 bg-blue-600 text-white rounded text-xs hover:bg-blue-700')}
        >
          Edit
        </Link>
      )}

      <button
        type="button"
        onClick={() => setViewOpen(true)}
        className={cn(TAP_MD, 'px-2 py-0.5 bg-slate-600 text-white rounded text-xs hover:bg-slate-700')}
      >
        View
      </button>

      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <button
            type="button"
            aria-label={`${d.name} actions`}
            className={cn(TAP_MD, 'px-2 py-0.5 bg-gray-100 text-gray-700 rounded text-xs hover:bg-gray-200 inline-flex items-center gap-1')}
          >
            Action
            <MoreHorizontal className="w-3 h-3" />
          </button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-52">
          <DropdownMenuItem onSelect={() => setDrawerOpen(true)}>
            <PanelRightOpen className="w-3.5 h-3.5 mr-2" />
            Command center
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem asChild>
            {/* tap-ok: asChild pair — the wrapping DropdownMenuItem primitive already carries TAP_MD + flex, merged onto this Link via Radix Slot */}
            <Link href={`/dashboard/admin/clients/detachments/${d.id}?tab=manhours`}>
              <FileText className="w-3.5 h-3.5 mr-2" />
              View IDOF
            </Link>
          </DropdownMenuItem>
          <DropdownMenuItem asChild>
            {/* tap-ok: asChild pair — the wrapping DropdownMenuItem primitive already carries TAP_MD + flex, merged onto this Link via Radix Slot */}
            <Link href={rosterHref}>
              <Users className="w-3.5 h-3.5 mr-2" />
              {clusterSize > 1 ? `View Roster (${clusterSize} stores)` : 'View Roster'}
            </Link>
          </DropdownMenuItem>
          {canEdit && (
            <DropdownMenuItem asChild>
              {/* tap-ok: asChild pair — the wrapping DropdownMenuItem primitive already carries TAP_MD + flex, merged onto this Link via Radix Slot */}
              <Link href={`/dashboard/admin/clients/detachments/${d.id}/ddo`}>
                <ClipboardList className="w-3.5 h-3.5 mr-2" />
                Generate DDO
              </Link>
            </DropdownMenuItem>
          )}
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
          {canEdit && (
            <>
              <DropdownMenuSeparator />
              <DropdownMenuItem
                onClick={() => setDeleteOpen(true)}
                className="text-red-600 focus:text-red-700 focus:bg-red-50"
              >
                <Trash2 className="w-3.5 h-3.5 mr-2" />
                Delete
              </DropdownMenuItem>
            </>
          )}
          {canMerge && (
            <DropdownMenuItem onClick={() => setMergeOpen(true)}>
              <GitMerge className="w-3.5 h-3.5 mr-2" />
              Merge into another store…
            </DropdownMenuItem>
          )}
        </DropdownMenuContent>
      </DropdownMenu>

      <ConfirmActionDialog
        open={deleteOpen}
        onOpenChange={setDeleteOpen}
        title={`Delete the "${d.name}" detachment?`}
        description="This cannot be undone."
        confirmLabel="Delete"
        pendingLabel="Deleting…"
        pending={isDeleting}
        onConfirm={runDelete}
      />
      {canMerge && mergeOpen && (
        <MergeDetachmentDialog open={mergeOpen} onOpenChange={setMergeOpen} srcId={d.id} srcName={d.name} />
      )}
      <DetachmentCommandDrawer
        open={drawerOpen}
        onOpenChange={setDrawerOpen}
        id={d.id}
        name={d.name}
        status={d.status}
        detachmentId={d.detachment_id}
        area={d.area}
        city={d.city}
        clipboard={{
          name: d.name,
          contact_number: d.contact_number,
          address_1: d.address_1,
          address_2: d.address_2,
          city: d.city,
          uniform_type: d.uniform_type,
          duty_ds_start: d.duty_ds_start,
        }}
        dcName={dcName}
        dcContact={dcContact}
        rosterClusterIds={rosterClusterIds}
        canEdit={canEdit}
        canRoster={canRoster}
        canFileMovement={canFileMovement}
        triggerRef={drawerTriggerRef}
      />
      <TerminationDateDialog
        open={terminateOpen}
        storeLabel={d.name}
        storeId={d.id}
        startDate={d.start_date}
        today={today}
        busy={terminateBusy}
        error={terminateError}
        onCancel={() => setTerminateOpen(false)}
        onConfirm={(endDate) => void onTerminate(endDate)}
      />
      <ViewDialog
        open={viewOpen}
        onOpenChange={setViewOpen}
        d={d}
        clientName={clientName}
        dcName={dcName}
        dcContact={dcContact}
      />
    </div>
  )
}

function ViewDialog({
  open, onOpenChange, d, clientName, dcName, dcContact,
}: {
  open: boolean
  onOpenChange: (v: boolean) => void
  d: DetachmentSummary
  clientName: string | null
  dcName: string | null
  dcContact: string | null
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle className="text-base">{d.name}</DialogTitle>
        </DialogHeader>
        <dl className="grid grid-cols-3 gap-x-3 gap-y-2 text-sm">
          <Row label="Detachment ID" value={d.detachment_id} />
          <Row label="Status" value={d.status} />
          <Row label="Company" value={clientName} />
          <Row label="Area" value={d.area} />
          <Row label="City" value={d.city} />
          <Row label="Contact #" value={d.contact_number} />
          <Row label="Detachment Email" value={d.email} className="col-span-2" />
          <Row label="Address" value={formatAddress(d)} className="col-span-3" />
          <Row label="DC" value={dcName} />
          <Row label="DC Contact #" value={dcContact} className="col-span-2" />
          <Row label="Uniform" value={d.uniform_type} className="col-span-2" />
          <Row label="Start Duty" value={d.duty_ds_start} />
          <Row label="Start Date" value={d.start_date} />
        </dl>
      </DialogContent>
    </Dialog>
  )
}

function Row({ label, value, className }: { label: string; value: string | null; className?: string }) {
  return (
    <div className={className}>
      <dt className="text-[11px] uppercase tracking-wide text-gray-500">{label}</dt>
      <dd className="text-gray-900">{value ?? '—'}</dd>
    </div>
  )
}
