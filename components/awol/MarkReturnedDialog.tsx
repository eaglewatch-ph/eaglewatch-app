'use client'

// Shared "Mark letter returned" dialog — used by both the Active tab's
// RowActionsMenu and the Resolved tab's ResolvedRowActions so the two
// surfaces can never drift (extracted from active/RowActionsMenu.tsx, PR8b
// Task 16). Self-contained: takes only a noticeId and calls setNoticeDelivery
// directly.

import { useState, useTransition } from 'react'
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from '@/components/ui/dialog'
import { setNoticeDelivery } from '@/app/dashboard/admin/deployment/awol-notices/actions'
import { TAP_MD } from '@/lib/ui/tap-target'

export default function MarkReturnedDialog({
  open,
  onOpenChange,
  noticeId,
  onSaved,
}: {
  open: boolean
  onOpenChange: (v: boolean) => void
  noticeId: string | null
  /** Called after a successful save (dialog already closed): the caller's in-place refresh, never a page reload, which would discard another row's open draft. */
  onSaved: () => void
}) {
  const [reason, setReason] = useState('')
  const [error, setError]   = useState<string | null>(null)
  const [submitting, setSubmitting] = useState(false)
  const [, startTransition] = useTransition()

  function handleSubmit(e: React.FormEvent) {
    e.preventDefault()
    if (!noticeId) return
    if (reason.trim().length < 3) { setError('A reason of at least 3 characters is required.'); return }
    setError(null)
    setSubmitting(true)
    startTransition(async () => {
      const res = await setNoticeDelivery({ noticeId, status: 'returned', returnedReason: reason.trim() })
      setSubmitting(false)
      if (!res.ok) { setError(res.error); return }
      onOpenChange(false)
      setReason('')
      onSaved()
    })
  }

  return (
    <Dialog open={open} onOpenChange={(v) => { onOpenChange(v); if (!v) { setReason(''); setError(null) } }}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Mark letter returned</DialogTitle>
          <DialogDescription>
            The post office returned this letter to sender. Record why — it&rsquo;s kept on the notice for audit.
          </DialogDescription>
        </DialogHeader>
        <form onSubmit={handleSubmit} className="space-y-3 pt-2">
          <textarea
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            rows={3}
            autoFocus
            placeholder="e.g. Unknown addressee / moved out / insufficient address"
            className={`w-full rounded-md border border-slate-300 bg-white px-3 py-2 text-base md:text-sm focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 resize-none ${TAP_MD}`}
          />
          {error && <p className="text-sm text-red-600">{error}</p>}
          <DialogFooter>
            <button
              type="button"
              onClick={() => onOpenChange(false)}
              className={`rounded-md border border-slate-300 px-3 py-1.5 text-sm text-slate-700 hover:bg-slate-50 ${TAP_MD}`}
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={submitting}
              className={`rounded-md bg-orange-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-orange-700 disabled:opacity-50 ${TAP_MD}`}
            >
              {submitting ? 'Saving…' : 'Mark returned'}
            </button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
