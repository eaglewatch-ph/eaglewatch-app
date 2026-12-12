'use client'

// Confirm-and-file dialog for the manual "File discipline case" action
// (Active + Resolved kebabs). Facts only: the created IAS record carries the
// incident narrative and offense — the Discipline Officer decides the action.
import { useTransition } from 'react'
import { toast } from 'sonner'
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent,
  AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from '@/components/ui/alert-dialog'
import { fileDisciplineCase } from '@/app/dashboard/admin/deployment/awol-notices/actions'
import { TAP_MD } from '@/lib/ui/tap-target'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { isNextRedirect } from '@/lib/offline/queue-handlers'
import { maybeDoneText, actionFailureText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'
import { noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'

export default function FileDisciplineDialog({
  open, onOpenChange, caseId, guardName, detachmentName, sentCount, isPermanent,
}: {
  open: boolean
  onOpenChange: (v: boolean) => void
  caseId: string
  guardName: string
  detachmentName: string
  sentCount: number
  isPermanent: boolean
}) {
  const safeRefresh = useSafeRefresh()
  const [pending, startTransition] = useTransition()

  function handleConfirm() {
    startTransition(async () => {
      let r: Awaited<ReturnType<typeof fileDisciplineCase>>
      try {
        r = await fileDisciplineCase(caseId)
      } catch (e) {
        if (isNextRedirect(e)) return // navigation in progress — no toast
        addBreadcrumbLazy('action.rejected', 'awol:file-discipline')
        // The call rejected (network drop, deploy): the case may already be filed. Fixed text, one probed refresh
        // (awaited inside the transition so the dialog stays locked until it is decided); the dialog stays open for a retry.
        toast.error(actionFailureText(e, maybeDoneText('Filing the case', 'filed')))
        if (!isSignedOutRejection(e)) await safeRefresh()
        return
      }
      // The server answered: a returned refusal repaints nothing, so a refresh an earlier rejected attempt left owed runs here (the ok path refreshes below).
      const refreshOwed = noteServerReached()
      if (!r.ok) { toast.error(r.error); if (refreshOwed) await safeRefresh(); return }
      toast.success(
        r.alreadyExisted
          ? `Already filed — ${r.blotterCaseNo}`
          : `Discipline case ${r.blotterCaseNo} filed`,
        {
          action: {
            label: 'Open',
            onClick: () => window.open(`/dashboard/admin/discipline-cases?case=${r.iasId}`, '_blank', 'noopener'),
          },
        },
      )
      // The action revalidates nothing: refresh first (awaited inside the transition, so the dialog stays locked until the refreshed rows land), then close.
      await safeRefresh({ startTransition })
      onOpenChange(false)
    })
  }

  return (
    <AlertDialog open={open} onOpenChange={(next) => { if (!next && !pending) onOpenChange(false) }}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>File discipline case</AlertDialogTitle>
          <AlertDialogDescription>
            Files an IAS record for <span className="font-medium">{guardName}</span> ({detachmentName}) with the
            AWOL facts on record — last duty date and {sentCount > 0
              ? `${sentCount} notice letter${sentCount === 1 ? '' : 's'} sent`
              : 'no notice letters sent yet'}{isPermanent ? ', declared permanent AWOL' : ''}.
            The Discipline Officer decides the recommendation and action — nothing is pre-judged.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel className={TAP_MD} disabled={pending}>Cancel</AlertDialogCancel>
          <AlertDialogAction className={TAP_MD} onClick={(e) => { e.preventDefault(); handleConfirm() }} disabled={pending}>
            {pending ? 'Filing…' : 'File case'}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}
