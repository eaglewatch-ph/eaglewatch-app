'use client'

import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { startTransition, useActionState, useId, useState, useTransition } from 'react'
import { Flag, MoreHorizontal } from 'lucide-react'
import { toast } from 'sonner'
import {
  Dialog, DialogContent, DialogDescription, DialogFooter,
  DialogHeader, DialogTitle,
} from '@/components/ui/dialog'
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem,
  DropdownMenuSeparator, DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import ConfirmActionDialog from '@/components/ConfirmActionDialog'
import { isNextRedirect } from '@/lib/offline/queue-handlers'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { actionFailureText, maybeDoneText } from '@/lib/ui/failure-text'
import type { IdofEntry } from '@/types/master-lists'
import { updateIdof, deleteIdof, flagIdof, unflagIdof } from './actions'
import IdofHoursFromDateDialog from './IdofHoursFromDateDialog'
import { AutoCloseQuestion } from './idof-form-parts'
import { loadedLineKey } from './parse-idof-form'
import type { IdofSaveResult } from './save-idof'
import { PhtDate } from '@/components/datetime/PhtDate'
import { cn } from '@/lib/utils'
import { TAP_MD, TAP_SELECT_MD } from '@/lib/ui/tap-target'
import { noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import { useUrlParams } from '@/lib/use-url-params'
import { isSignedOutRejection } from '@/lib/auth/signed-out'

const DAY_KEYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'] as const
const DAY_LABELS: Record<typeof DAY_KEYS[number], string> = {
  mon: 'Mon', tue: 'Tue', wed: 'Wed', thu: 'Thu', fri: 'Fri', sat: 'Sat', sun: 'Sun',
}

interface Props {
  detachmentId: string
  detachmentName: string
  entry: IdofEntry
  /** Server-computed canEditSection(access, 'clients'): without it "Hours changed on a date" is not offered. */
  canEdit?: boolean
}

export default function IdofRowActions({ detachmentId, detachmentName, entry, canEdit = false }: Props) {
  const router = useRouter()
  const safeRefresh = useSafeRefresh()
  const [viewOpen, setViewOpen] = useState(false)
  const [flagOpen, setFlagOpen] = useState(false)
  const [hoursOpen, setHoursOpen] = useState(false)
  const [, dupTransition] = useTransition()
  // Each confirm dialog owns its transition and open flag.
  const [deleteOpen, setDeleteOpen] = useState(false)
  const [isDeleting, delTransition] = useTransition()
  const [unflagOpen, setUnflagOpen] = useState(false)
  const [isUnflagging, unflagTransition] = useTransition()
  const { writeParams } = useUrlParams()

  const isFlagged = !!entry.flag_missing_data_reason

  // A row materialized by an approved augmentation report has exactly ONE
  // writer — the report's own approve/reject/unapprove flow. Provenance is
  // `augmentation_report_id != null`, NEVER `import_source` (that stays
  // NULL on these rows). IDOF must never offer a second writer of this row.
  if (entry.augmentation_report_id) {
    return (
      <div className="flex justify-end items-center gap-1.5">
        <span
          title="Materialized by an approved augmentation report — edit it from the report queue."
          className="inline-flex items-center rounded-full bg-indigo-100 text-indigo-700 px-2 py-0.5 text-[11px] font-medium whitespace-nowrap"
        >
          From augmentation report
        </span>
        <Link
          href="/dashboard/admin/clients/idof/augmentation"
          className={cn(TAP_MD, 'inline-flex items-center px-2 py-0.5 bg-indigo-600 text-white rounded text-xs hover:bg-indigo-700 whitespace-nowrap')}
        >
          Edit via report →
        </Link>
      </div>
    )
  }

  function onDuplicate() {
    // Not an insert any more: opens an unsaved prefilled create form (the copy is saved, with its auto-close answer, only on Save).
    dupTransition(() => { router.push(`/dashboard/admin/clients/detachments/${detachmentId}/idofs/new?duplicate=${entry.id}`) })
  }
  function runDelete() {
    delTransition(async () => {
      try {
        // deleteIdof only revalidates the detachment page it's called from —
        // it never redirects — so the after-save notice reads idofSaved
        // client-side rather than the server-tagged redirect the full-page saves
        // use (lib/safe-redirect.ts's withQueryParam). That notice is the
        // success feedback, so no extra success toast. { deleted: false } (augmentation-owned,
        // already gone, or RLS-filtered) saved nothing: no flag, an info toast instead.
        const result = await deleteIdof(detachmentId, entry.id)
        // The server answered: { deleted: true } revalidates the page, { deleted: false } revalidates nothing, so a refresh owed by an earlier
        // rejected call (it may have landed) runs after it.
        const refreshOwed = noteServerReached()
        if (result.deleted) {
          writeParams(sp => sp.set('idofSaved', detachmentId), { shallow: true })
        } else {
          toast.info('Nothing was deleted — this IDOF line is owned by an augmentation report or was already removed')
          if (refreshOwed) await safeRefresh()
        }
      } catch (err) {
        // A redirect rejection means navigation is in progress.
        if (isNextRedirect(err)) return
        addBreadcrumbLazy('action.rejected', 'detachments:delete-idof')
        // The call itself rejected (or the action threw): the delete may have landed with only the response lost.
        // Refresh once (through the reachability probe) so the IDOF list (props from the page) shows the truth. Awaited inside the transition so the
        // dialog's lock holds until it settles.
        toast.error(actionFailureText(err, maybeDoneText('Delete', 'deleted')))
        if (!isSignedOutRejection(err)) await safeRefresh()
      } finally {
        setDeleteOpen(false)
      }
    })
  }
  // FlagDialog closes itself, then calls this: opening the confirm is a state flip in the same handler.
  function onUnflag() { setUnflagOpen(true) }
  function runUnflag() {
    unflagTransition(async () => {
      try {
        await unflagIdof(detachmentId, entry.id) // revalidates the detachment page; throws on gate denial / DB error
        noteServerReached() // the server answered and revalidated: a refresh owed by an earlier rejection is covered
        toast.success('Missing-data flag cleared')
      } catch (err) {
        if (isNextRedirect(err)) return
        addBreadcrumbLazy('action.rejected', 'detachments:unflag-idof')
        // The unflag may have landed with only the response lost: refresh once so the flag badge shows the truth.
        toast.error(actionFailureText(err, maybeDoneText('Clearing the flag', 'cleared')))
        if (!isSignedOutRejection(err)) await safeRefresh()
      } finally {
        setUnflagOpen(false)
      }
    })
  }

  return (
    // The windows below are portals: without this their events bubble on to the store form (a change marks it unsaved; a submit saves the store, not the line).
    <div className="flex justify-end gap-1.5" onChange={(e) => e.stopPropagation()} onSubmit={(e) => e.stopPropagation()}>
      <Link
        href={`/dashboard/admin/clients/detachments/${detachmentId}/idofs/${entry.id}`}
        className={cn(TAP_MD, 'inline-flex items-center px-2 py-0.5 bg-blue-600 text-white rounded text-xs hover:bg-blue-700')}
      >
        Edit
      </Link>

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
            aria-label={`IDOF ${entry.idof_number ?? entry.post_assignment}${entry.start_date ? ` from ${entry.start_date}` : ''} actions`}
            className={cn(TAP_MD, 'px-2 py-0.5 bg-gray-100 text-gray-700 rounded text-xs hover:bg-gray-200 inline-flex items-center gap-1')}
          >
            Action
            <MoreHorizontal className="w-3 h-3" />
          </button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-48">
          <DropdownMenuItem onClick={onDuplicate}>
            Duplicate
          </DropdownMenuItem>
          {/* Increase lines only: a decrease cancels an increase at the same hours, so its hours are corrected on the lines by hand. */}
          {canEdit && entry.request_type === 'increase' && (
            <DropdownMenuItem onClick={() => setHoursOpen(true)}>
              Hours changed on a date
            </DropdownMenuItem>
          )}
          <DropdownMenuItem onClick={() => setFlagOpen(true)}>
            <Flag className={`w-3.5 h-3.5 mr-2 ${isFlagged ? 'text-amber-600 fill-amber-400' : ''}`} />
            {isFlagged ? 'View Flag Reason' : 'Flag (Missing Data)'}
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem
            onClick={() => setDeleteOpen(true)}
            className="text-red-600 focus:text-red-700 focus:bg-red-50"
          >
            Delete
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>

      {/* Mounted only while open, so each opening starts from the line's current hours with no date. */}
      {hoursOpen && <IdofHoursFromDateDialog detachmentId={detachmentId} entry={entry} onClose={() => setHoursOpen(false)} />}
      <ViewEditDialog
        open={viewOpen}
        onOpenChange={setViewOpen}
        detachmentId={detachmentId}
        detachmentName={detachmentName}
        entry={entry}
      />
      <FlagDialog
        open={flagOpen}
        onOpenChange={setFlagOpen}
        detachmentId={detachmentId}
        idofId={entry.id}
        currentReason={entry.flag_missing_data_reason}
        onUnflag={onUnflag}
      />
      <ConfirmActionDialog
        open={deleteOpen}
        onOpenChange={setDeleteOpen}
        title="Delete this IDOF entry?"
        description="This cannot be undone."
        confirmLabel="Delete"
        pendingLabel="Deleting…"
        pending={isDeleting}
        onConfirm={runDelete}
      />
      <ConfirmActionDialog
        open={unflagOpen}
        onOpenChange={setUnflagOpen}
        title="Clear the missing-data flag on this IDOF?"
        description="The flag reason will be removed."
        confirmLabel="Clear flag"
        pendingLabel="Clearing…"
        pending={isUnflagging}
        onConfirm={runUnflag}
      />
    </div>
  )
}

// Compact summary dialog — every field of the IDOF row in a dense 3-column
// grid, save uses the same updateIdof server action as the full edit page.
function ViewEditDialog({
  open, onOpenChange, detachmentId, detachmentName, entry,
}: {
  open: boolean
  onOpenChange: (v: boolean) => void
  detachmentId: string
  detachmentName: string
  entry: IdofEntry
}) {
  const { writeParams } = useUrlParams()
  const autoCloseHelpId = useId()
  const [state, formAction, isPending] = useActionState(async (prev: IdofSaveResult, formData: FormData) => {
    const result = await updateIdof(detachmentId, entry.id, prev, formData)
    const saved = result?.saved
    if (saved) {
      // As after Delete: the action only revalidates, and the after-save notice is tagged here, so the tab and the store form stay.
      writeParams(sp => {
        sp.set('idofSaved', detachmentId)
        if (saved.storeClosedOn) sp.set('idofStoreClosed', saved.storeClosedOn)
      }, { shallow: true })
      // Closed here, not in an effect on `state`: the last result stays "saved" and would close the window when opened again.
      onOpenChange(false)
    }
    return result
  }, {})

  // Not <form action={formAction}>: React resets such a form after the action, so a refused save would put the stored values back.
  function handleSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault()
    const formData = new FormData(e.currentTarget)
    startTransition(() => formAction(formData))
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle className="text-base">Authorized Manhour — {detachmentName}</DialogTitle>
          <DialogDescription className="text-xs">
            Quick edit. Use the full Edit page for attachments.
          </DialogDescription>
        </DialogHeader>

        <form method="post" onSubmit={handleSubmit} className="space-y-3 text-sm">
          <LoadedLine entry={entry} />
          {/* No inputs here for the photos or the paper trail: updateIdof then leaves them as stored. */}
          <input type="hidden" name="quick_edit" value="1" />
          <div className="grid grid-cols-3 gap-2">
            <Field label="Post Assignment *" className="col-span-3">
              <input
                type="text" name="post_assignment" required
                defaultValue={entry.post_assignment ?? ''}
                className={cn(TAP_MD, 'w-full border border-gray-300 rounded px-2 py-1 text-base md:text-sm')}
              />
            </Field>
            <Field label="Request Type *">
              <select name="request_type" required defaultValue={entry.request_type ?? 'increase'}
                className={cn(TAP_SELECT_MD, 'w-full border border-gray-300 rounded px-2 py-1 text-base md:text-sm')}>
                <option value="increase">Increase</option>
                <option value="decrease">Decrease</option>
              </select>
            </Field>
            <Field label="Post Type *">
              <select name="post_type" required defaultValue={entry.post_type ?? 'permanent'}
                className={cn(TAP_SELECT_MD, 'w-full border border-gray-300 rounded px-2 py-1 text-base md:text-sm')}>
                <option value="permanent">Permanent</option>
                <option value="temporary">Temporary</option>
              </select>
            </Field>
            <Field label="Request Date">
              <input type="date" name="request_date" defaultValue={entry.request_date ?? ''}
                className={cn(TAP_MD, 'w-full border border-gray-300 rounded px-2 py-1 text-base md:text-sm')} />
            </Field>
            <Field label="Start Date *">
              <input type="date" name="start_date" required defaultValue={entry.start_date ?? ''}
                className={cn(TAP_MD, 'w-full border border-gray-300 rounded px-2 py-1 text-base md:text-sm')} />
            </Field>
            <Field label="End Date">
              {/* As on the full form: an auto-filled date is not posted back, or the save would take it for a real one. */}
              <input type="date" name="end_date" defaultValue={entry.synthetic_end_date ? '' : (entry.end_date ?? '')}
                className={cn(TAP_MD, 'w-full border border-gray-300 rounded px-2 py-1 text-base md:text-sm')} />
              {entry.synthetic_end_date && (
                <p className="text-xs text-muted-foreground mt-0.5">Blank keeps the auto-filled date{entry.end_date && <> (<PhtDate ymd={entry.end_date} />)</>}.</p>
              )}
            </Field>
            <Field label="Hours">
              <input type="number" name="hours_per_day" min="0" step="0.25"
                defaultValue={entry.hours_per_day ?? 12}
                className={cn(TAP_MD, 'w-full border border-gray-300 rounded px-2 py-1 text-base md:text-sm')} />
            </Field>
            <Field label="IDOF No.">
              <input type="text" name="idof_number" defaultValue={entry.idof_number ?? ''}
                className={cn(TAP_MD, 'w-full border border-gray-300 rounded px-2 py-1 text-base md:text-sm')} />
            </Field>
            <Field label="IDOF Type">
              <select name="idof_type" defaultValue={entry.idof_type ?? ''}
                className={cn(TAP_SELECT_MD, 'w-full border border-gray-300 rounded px-2 py-1 text-base md:text-sm')}>
                <option value="">— Select —</option>
                <option value="text">Text</option>
                <option value="viber">Viber</option>
                <option value="email">Email</option>
                <option value="logbook">Logbook</option>
                <option value="form">Form</option>
              </select>
            </Field>
          </div>

          <div>
            <p className="text-xs font-medium text-gray-700 mb-1">Guard counts per day</p>
            <div className="grid grid-cols-[auto_repeat(7,minmax(0,1fr))] gap-1 items-center">
              <span></span>
              {DAY_KEYS.map((d) => (
                <span key={d} className="text-[10px] text-gray-500 text-center">{DAY_LABELS[d]}</span>
              ))}
              <span className="text-[10px] font-semibold text-gray-700 pr-1">DS</span>
              {DAY_KEYS.map((d) => (
                <input key={`${d}_ds_count`} type="number" name={`${d}_ds_count`} min="0"
                  defaultValue={(entry as unknown as Record<string, number>)[`${d}_ds_count`] ?? 0}
                  className={cn(TAP_MD, 'w-full border border-gray-300 rounded px-1.5 py-1 text-base md:text-sm text-center')} />
              ))}
              <span className="text-[10px] font-semibold text-gray-700 pr-1">NS</span>
              {DAY_KEYS.map((d) => (
                <input key={`${d}_ns_count`} type="number" name={`${d}_ns_count`} min="0"
                  defaultValue={(entry as unknown as Record<string, number>)[`${d}_ns_count`] ?? 0}
                  className={cn(TAP_MD, 'w-full border border-gray-300 rounded px-1.5 py-1 text-base md:text-sm text-center')} />
              ))}
            </div>
          </div>

          <div>
            <label className="block text-[11px] font-medium text-gray-600 mb-0.5">Remarks</label>
            <textarea name="remarks" rows={2}
              defaultValue={entry.remarks ?? ''}
              className={cn(TAP_MD, 'w-full border border-gray-300 rounded px-2 py-1 text-base md:text-sm')} />
          </div>

          {/* Shown only when the save asks for it: this window has no ledger to tell beforehand. */}
          {state?.ask && (
            <AutoCloseQuestion name="auto_close_when_ended" helpId={autoCloseHelpId} defaultValue={entry.auto_close_when_ended} />
          )}

          {state?.error && <p className="text-xs text-red-600">{state.error}</p>}

          <DialogFooter className="pt-2">
            <button type="button" onClick={() => onOpenChange(false)}
              className={cn(TAP_MD, 'px-3 py-1.5 text-sm text-gray-600 hover:text-gray-900')}>
              Cancel
            </button>
            <button type="submit" disabled={isPending}
              className={cn(TAP_MD, 'px-3 py-1.5 bg-blue-600 text-white text-sm font-medium rounded hover:bg-blue-700 disabled:opacity-50')}>
              {isPending ? 'Saving…' : 'Save'}
            </button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}

/** The line as it was when the window's inputs mounted: a refresh while it is open changes `entry`, not what was typed. */
function LoadedLine({ entry }: { entry: IdofEntry }) {
  const [loaded] = useState(() => loadedLineKey(entry))
  return <input type="hidden" name="loaded_line" value={loaded} />
}

function Field({ label, children, className }: { label: string; children: React.ReactNode; className?: string }) {
  return (
    <div className={className}>
      <label className="block text-[11px] font-medium text-gray-600 mb-0.5">{label}</label>
      {children}
    </div>
  )
}

// Combined flag dialog — collects a reason when the row isn't flagged yet,
// or shows the existing reason + an Unflag button when it is.
function FlagDialog({
  open, onOpenChange, detachmentId, idofId, currentReason, onUnflag,
}: {
  open: boolean
  onOpenChange: (v: boolean) => void
  detachmentId: string
  idofId: string
  currentReason: string | null
  onUnflag: () => void
}) {
  const action = flagIdof.bind(null, detachmentId, idofId)
  const [state, formAction, isPending] = useActionState(action, {})

  if (currentReason) {
    return (
      <Dialog open={open} onOpenChange={onOpenChange}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle className="text-base flex items-center gap-2">
              <Flag className="w-4 h-4 text-amber-600 fill-amber-400" />
              Flagged: Missing Data
            </DialogTitle>
          </DialogHeader>
          <div className="rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-900 whitespace-pre-wrap">
            {currentReason}
          </div>
          <DialogFooter>
            <button type="button" onClick={() => onOpenChange(false)}
              className={cn(TAP_MD, 'px-3 py-1.5 text-sm text-gray-600 hover:text-gray-900')}>
              Close
            </button>
            <button type="button" onClick={() => { onOpenChange(false); onUnflag() }}
              className={cn(TAP_MD, 'px-3 py-1.5 bg-amber-600 text-white text-sm font-medium rounded hover:bg-amber-700')}>
              Unflag (Admin)
            </button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    )
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle className="text-base">Flag Missing Data</DialogTitle>
          <DialogDescription className="text-xs">
            Note what's missing or incorrect. Other admins will see this reason.
          </DialogDescription>
        </DialogHeader>
        <form action={formAction} className="space-y-3">
          <textarea
            name="reason" required rows={4}
            placeholder="e.g. Missing IDOF number; awaiting client confirmation."
            className={cn(TAP_MD, 'w-full border border-gray-300 rounded px-2 py-1.5 text-base md:text-sm focus:outline-none focus:ring-2 focus:ring-amber-500')}
          />
          {state?.error && <p className="text-xs text-red-600">{state.error}</p>}
          <DialogFooter>
            <button type="button" onClick={() => onOpenChange(false)}
              className={cn(TAP_MD, 'px-3 py-1.5 text-sm text-gray-600 hover:text-gray-900')}>
              Cancel
            </button>
            <button type="submit" disabled={isPending}
              className={cn(TAP_MD, 'px-3 py-1.5 bg-amber-600 text-white text-sm font-medium rounded hover:bg-amber-700 disabled:opacity-50')}>
              {isPending ? 'Flagging…' : 'Flag'}
            </button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
