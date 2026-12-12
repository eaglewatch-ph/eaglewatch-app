'use client'
import { useState } from 'react'
import { toast } from 'sonner'
import { MoreHorizontal, Pencil, Ban, RotateCcw, History, Flag } from 'lucide-react'
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem,
  DropdownMenuSeparator, DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { Button } from '@/components/ui/button'
import ConfirmActionDialog from '@/components/ConfirmActionDialog'
import { reopenVoidedSource } from '@/lib/ias/correction-actions'
import { isNextRedirect } from '@/lib/offline/queue-handlers'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { maybeDoneText, actionFailureText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'
import { noteServerReached, useSafeRefresh, UNSAVED_EDITS_TOAST_TEXT } from '@/lib/ui/safe-refresh'
import { VoidIasDialog } from './VoidIasDialog'
import { EditIasForm, type EditableIas } from './EditIasForm'
import { IasHistoryPopover } from './IasHistoryPopover'

export type IasActionRow = EditableIas & {
  voided_at: string | null
  discipline_officer_signed_at: string | null
}

export function IasActionsMenu({ ias, relatedWarning }: { ias: IasActionRow; relatedWarning?: string | null }) {
  const safeRefresh = useSafeRefresh()
  const [modal, setModal] = useState<null | 'void' | 'unvoid' | 'edit' | 'history' | 'reopen'>(null)
  const [reopening, setReopening] = useState(false)
  const voided = !!ias.voided_at
  const finalized = !!ias.discipline_officer_signed_at

  // Re-run the source cleanup of a voided case (a void whose cleanup failed left the source flag pointing at it). The IAS stays voided.
  async function reopen() {
    setReopening(true)
    try {
      const r = await reopenVoidedSource({ iasId: ias.id })
      // The server answered: a returned refusal revalidates nothing, so a refresh an earlier rejected attempt left owed runs here (the ok path repaints below).
      const owed = noteServerReached()
      if (!r.ok) {
        toast.error(r.error)
        if (owed) void safeRefresh({ message: UNSAVED_EDITS_TOAST_TEXT })
        return
      }
      if (r.warning) toast.warning(r.warning); else toast.success('Source flag re-opened.')
      setModal(null)
      await safeRefresh() // the action revalidates nothing
    } catch (e) {
      if (isNextRedirect(e)) return // navigation in progress — no message
      addBreadcrumbLazy('action.rejected', 'ias:reopen-source')
      toast.error(actionFailureText(e, maybeDoneText('Re-open', 're-opened')))
      if (!isSignedOutRejection(e)) void safeRefresh({ message: UNSAVED_EDITS_TOAST_TEXT })
    } finally { setReopening(false) }
  }

  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button type="button" variant="ghost" size="icon-sm" aria-label="IAS actions" className="text-muted-foreground">
            <MoreHorizontal className="size-4" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-48">
          {!voided && !finalized && (
            <DropdownMenuItem onSelect={() => setModal('edit')}>
              <Pencil className="mr-2 size-3.5" />
              Edit incident
            </DropdownMenuItem>
          )}
          {!voided && (
            <DropdownMenuItem variant="destructive" onSelect={() => setModal('void')}>
              <Ban className="mr-2 size-3.5" />
              Void
            </DropdownMenuItem>
          )}
          {voided && (
            <DropdownMenuItem onSelect={() => setModal('unvoid')} className="text-emerald-700 focus:bg-emerald-50 focus:text-emerald-800">
              <RotateCcw className="mr-2 size-3.5" />
              Un-void
            </DropdownMenuItem>
          )}
          {voided && (
            <DropdownMenuItem onSelect={() => setModal('reopen')}>
              <Flag className="mr-2 size-3.5" />
              Re-open source flag
            </DropdownMenuItem>
          )}
          <DropdownMenuSeparator />
          <DropdownMenuItem onSelect={() => setModal('history')}>
            <History className="mr-2 size-3.5" />
            View history
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>

      {modal === 'edit' && <EditIasForm ias={ias} onClose={() => setModal(null)} />}
      {(modal === 'void' || modal === 'unvoid') && (
        <VoidIasDialog iasId={ias.id} blotter={ias.blotter_case_no} mode={modal} relatedWarning={relatedWarning} onClose={() => setModal(null)} />
      )}
      <ConfirmActionDialog
        open={modal === 'reopen'} onOpenChange={(o) => { if (!o) setModal(null) }}
        title="Re-open the source flag?"
        description="Re-open the flag this voided IAS came from (for example a biometric violation), so it can be re-filed or a site merge can go ahead. The IAS stays voided."
        confirmLabel="Re-open source flag" pendingLabel="Re-opening…" pending={reopening}
        onConfirm={() => void reopen()}
      />
      {modal === 'history' && <IasHistoryPopover iasId={ias.id} onClose={() => setModal(null)} />}
    </>
  )
}
