// app/dashboard/admin/human-resources/employees/[id]/_shared/ConfirmDeleteButton.tsx
'use client'

// The one red "Delete" for a record on an employee tab: opens a ConfirmActionDialog (destructive) that names what goes, and runs the
// given server action only once confirmed. A returned `{ ok: false, error }` toasts the error and keeps the dialog open to retry; a
// rejection shows a fixed retry sentence (signed-out note when signed out), leaves a breadcrumb and re-reads the page once
// (h34). A success needs no refresh: the actions revalidate the tab's routes.

import { useState } from 'react'
import { toast } from 'sonner'
import ConfirmActionDialog from '@/components/ConfirmActionDialog'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { actionFailureText, maybeDoneText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'
import { noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'

type DeleteResult = { ok: true } | { ok: false; error: string }

export default function ConfirmDeleteButton({ what, action, disabled = false }: {
  /** What is deleted, in the sentence "Delete <what>?" (e.g. "this offense record"). */
  what: string
  /** Runs the server action; called only after the dialog's confirm. */
  action: () => Promise<DeleteResult>
  /** Freeze the trigger while a sibling save is in flight. */
  disabled?: boolean
}) {
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const safeRefresh = useSafeRefresh()

  async function confirm() {
    setBusy(true)
    try {
      const res = await action()
      // The server answered: drop a stale connection-lost toast. An ok revalidated the pages, so only a returned error can owe a refresh.
      const refreshOwed = noteServerReached()
      if (!res.ok) {
        toast.error(res.error)
        if (refreshOwed) await safeRefresh()
        return
      }
      setOpen(false)
    } catch (e) {
      addBreadcrumbLazy('action.rejected', 'employee-record:delete')
      toast.error(actionFailureText(e, maybeDoneText('Delete', 'deleted')))
      if (!isSignedOutRejection(e)) await safeRefresh()
    } finally {
      setBusy(false)
    }
  }

  return (
    <>
      <button type="button" disabled={disabled || busy} onClick={() => setOpen(true)}
              className={cn('inline-flex items-center text-xs text-red-600 hover:underline disabled:opacity-50', TAP_MD)}>Delete</button>
      <ConfirmActionDialog
        open={open} onOpenChange={setOpen} title={`Delete ${what}?`} confirmVariant="destructive"
        confirmLabel="Delete" pendingLabel="Deleting…" pending={busy}
        description={`This permanently deletes ${what}. It cannot be undone.`}
        onConfirm={() => void confirm()}
      />
    </>
  )
}
