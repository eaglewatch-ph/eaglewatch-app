// app/dashboard/admin/manhour/manpower-deviation/AuditApproveDialog.tsx
//
// Single-step audit-override dialog. Collects audit reason + confirms in one
// step (no separate BulkConfirmDialog hop since the audit reason input IS the
// meaningful friction). Built on shadcn Dialog → Radix Portal, focus trap,
// body scroll lock, Escape-to-close, and focus restore to trigger on close.

'use client'

import { useEffect, useRef, useState, useTransition } from 'react'
import { CircleAlert } from 'lucide-react'
import {
  Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription, DialogFooter,
} from '@/components/ui/dialog'
import { Alert, AlertDescription } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import { Textarea } from '@/components/ui/textarea'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { actionFailureText, maybeDoneText } from '@/lib/ui/failure-text'
import { isNextRedirect } from '@/lib/offline/queue-handlers'

type Props = {
  open: boolean
  rowId: string | null
  /** Display label for the deviation, e.g. "Extension for Juan Cruz · 2026-05-19". */
  label: string
  onSubmit: (rowId: string, auditReason: string) => Promise<{ error?: string }>
  onClose:  () => void
}

export default function AuditApproveDialog({ open, rowId, label, onSubmit, onClose }: Props) {
  const [reason, setReason] = useState('')
  const [error, setError]   = useState<string | null>(null)
  const [pending, startTransition] = useTransition()
  const textareaRef = useRef<HTMLTextAreaElement | null>(null)

  // Reset state whenever the dialog opens for a different row (or re-opens).
  useEffect(() => {
    if (open) {
      setReason('')
      setError(null)
    }
  }, [open, rowId])

  function submit() {
    if (!rowId) return
    if (!reason.trim()) {
      setError('Audit reason is required.')
      textareaRef.current?.focus()
      return
    }
    setError(null)
    startTransition(async () => {
      let result: Awaited<ReturnType<typeof onSubmit>>
      try {
        result = await onSubmit(rowId, reason)
      } catch (e) {
        if (isNextRedirect(e)) return
        addBreadcrumbLazy('action.rejected', 'audit-approve:submit')
        // Rejected (network drop, deploy): the approval may have landed. Fixed text, never the exception's; the caller repaints.
        setError(actionFailureText(e, maybeDoneText('Audit approve', 'approved')))
        textareaRef.current?.focus()
        return
      }
      if (result.error) {
        setError(result.error)
        textareaRef.current?.focus()
      } else {
        setReason('')
        onClose()
      }
    })
  }

  return (
    <Dialog open={open && !!rowId} onOpenChange={(next) => { if (!next) onClose() }}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Audit &amp; Approve</DialogTitle>
          <DialogDescription>
            {label}. This will override the previous denial — the original
            denial reason is preserved separately for the audit trail.
          </DialogDescription>
        </DialogHeader>

        <Textarea
          ref={textareaRef}
          value={reason}
          onChange={(e) => setReason(e.target.value)}
          placeholder="Audit reason (required) — explain why this denial is being overridden"
          rows={4}
          aria-invalid={!!error}
          autoFocus
        />
        {error && (
          <Alert variant="destructive" className="py-2">
            <CircleAlert />
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        )}

        <DialogFooter>
          <Button
            type="button"
            variant="outline"
            onClick={onClose}
            disabled={pending}
            className="min-h-[44px]"
          >
            Cancel
          </Button>
          <Button
            type="button"
            onClick={submit}
            disabled={pending}
            className="bg-blue-600 hover:bg-blue-700 text-white min-h-[44px]"
          >
            {pending ? 'Submitting…' : 'Confirm Audit & Approve'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
