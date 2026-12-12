'use client'

// Shared "write off" dialog for a returned AWOL letter with no better address
// on file — the follow-up strip's "Stop chasing…" action opens this (PR8b); a
// later task (bulk write-off) also imports it. Modeled on MarkReturnedDialog
// in RowActionsMenu.tsx: a required note (kept on the notice for audit) and a
// re-seed-on-open effect so a stale note from a previously opened notice can't
// leak into a different one.

import { useEffect, useState, useTransition } from 'react'
import { toast } from 'sonner'
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { acknowledgeReturnedNotice } from '../actions'
import { TAP_MD } from '@/lib/ui/tap-target'

export default function AcknowledgeDialog({
  noticeId,
  open,
  onOpenChange,
  onDone,
}: {
  noticeId: string
  open: boolean
  onOpenChange: (open: boolean) => void
  /** Called after a successful write-off (dialog already closed) — caller
   *  refreshes (e.g. `location.reload()`). */
  onDone?: () => void
}) {
  const [note, setNote] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [submitting, setSubmitting] = useState(false)
  const [, startTransition] = useTransition()

  // Re-seed on open — the component can stay mounted across notices, so
  // reset the note each time it's opened to avoid a stale-note leak.
  useEffect(() => {
    if (open) {
      setNote('')
      setError(null)
    }
  }, [open])

  const noteLen = note.trim().length

  function handleSubmit(e: React.FormEvent) {
    e.preventDefault()
    if (!noticeId) return
    if (noteLen < 3) { setError('A short note is required (why no better address exists).'); return }
    setError(null)
    setSubmitting(true)
    startTransition(async () => {
      const res = await acknowledgeReturnedNotice(noticeId, note.trim())
      setSubmitting(false)
      if (!res.ok) { setError(res.error); toast.error(res.error); return }
      toast.success('Letter written off.')
      onOpenChange(false)
      onDone?.()
    })
  }

  return (
    <Dialog open={open} onOpenChange={(v) => { onOpenChange(v); if (!v) { setNote(''); setError(null) } }}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Stop chasing this letter?</DialogTitle>
          <DialogDescription>
            Marks this returned letter resolved with no further re-mail. Record why — it&rsquo;s kept on the notice for audit.
          </DialogDescription>
        </DialogHeader>
        <form onSubmit={handleSubmit} className="space-y-3 pt-2">
          <textarea
            value={note}
            onChange={(e) => setNote(e.target.value)}
            rows={3}
            autoFocus
            placeholder="e.g. No better address on file / guard unreachable"
            className={`w-full rounded-md border border-input bg-background px-3 py-2 text-base md:text-sm focus:outline-none focus-visible:ring-2 focus-visible:ring-ring resize-none ${TAP_MD}`}
          />
          {error && <p className="text-sm text-destructive">{error}</p>}
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)} className={TAP_MD}>
              Cancel
            </Button>
            <Button type="submit" disabled={submitting || noteLen < 3} className={TAP_MD}>
              {submitting ? 'Saving…' : 'Stop chasing'}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}
