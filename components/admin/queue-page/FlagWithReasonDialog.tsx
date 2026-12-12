// components/admin/queue-page/FlagWithReasonDialog.tsx
'use client'

import { useEffect, useRef, useState } from 'react'
import { useFocusTrap } from '@/lib/use-focus-trap'
import { STATUS_LABELS, type StatusTone } from './tokens'
import { TAP_MD } from '@/lib/ui/tap-target'

type Props = {
  open: boolean
  target: StatusTone | null
  optional: boolean
  /** Required reasons only: the trimmed reason must be at least this long (default 1 = any non-empty). */
  minLength?: number
  /** Overrides the textarea placeholder (defaults suit a reviewer flagging someone else's report). */
  placeholder?: string
  warningBody?: string                  // e.g., "This will revert the guard's status to on-duty."
  onCancel: () => void
  onConfirm: (reason?: string) => Promise<void> | void
}

export default function FlagWithReasonDialog({
  open, target, optional, minLength = 1, placeholder, warningBody, onCancel, onConfirm,
}: Props) {
  const [reason, setReason] = useState('')
  const [busy, setBusy] = useState(false)
  const ref = useRef<HTMLTextAreaElement | null>(null)
  const dialogRef = useRef<HTMLDivElement>(null)
  useFocusTrap(open, dialogRef)

  useEffect(() => {
    if (open) {
      setReason('')
      setTimeout(() => ref.current?.focus(), 0)
    }
  }, [open])

  useEffect(() => {
    if (!open) return
    function onKey(e: KeyboardEvent) {
      if (e.key === 'Escape') onCancel()
    }
    const prevOverflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    document.addEventListener('keydown', onKey)
    return () => {
      document.body.style.overflow = prevOverflow
      document.removeEventListener('keydown', onKey)
    }
  }, [open, onCancel])

  if (!open || !target) return null

  const canSubmit = optional || reason.trim().length >= minLength

  async function submit() {
    if (!canSubmit) return
    setBusy(true)
    try {
      await onConfirm(reason.trim() || undefined)
    } finally {
      setBusy(false)
    }
  }

  return (
    <div
      // tap-ok: full-screen dismiss backdrop. `inset-0` is already the whole
      // viewport — there is nothing to grow, and it is not a control a thumb aims
      // for. The dialog's own buttons are the targets.
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4"
      onClick={() => { if (!busy) onCancel() }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="flag-with-reason-dialog-title"
        className="bg-white rounded-lg shadow-xl max-w-md w-full p-5"
        onClick={(e) => e.stopPropagation()}
      >
        <h3 id="flag-with-reason-dialog-title" className="text-base font-semibold text-gray-900">
          Move to <span className="font-bold">{STATUS_LABELS[target]}</span>
        </h3>
        {warningBody && (
          <p className="mt-2 text-sm text-amber-800 bg-amber-50 border border-amber-200 rounded p-2">
            {warningBody}
          </p>
        )}
        <label className="block mt-3 text-xs font-medium text-gray-700">
          Reason {optional ? <span className="text-gray-400">(optional)</span> : <span className="text-red-600">*</span>}
          {!optional && minLength > 1 && <span className="text-gray-400"> (min {minLength} characters)</span>}
        </label>
        <textarea
          ref={ref}
          value={reason}
          onChange={(e) => setReason(e.currentTarget.value)}
          className="mt-1 block w-full rounded border border-gray-300 text-base md:text-sm py-1.5 px-2 min-h-16"
          rows={3}
          placeholder={placeholder ?? (optional ? 'Optional note for the audit trail' : 'Required — visible to the submitter')}
        />
        <div className="mt-4 flex justify-end gap-2">
          <button type="button" onClick={onCancel} className={`px-3 py-1.5 rounded border border-gray-300 text-sm hover:bg-gray-50 inline-flex items-center justify-center ${TAP_MD}`} disabled={busy}>Cancel</button>
          <button
            type="button"
            onClick={submit}
            disabled={!canSubmit || busy}
            className={`px-3 py-1.5 rounded text-sm text-white inline-flex items-center justify-center ${TAP_MD} ${canSubmit && !busy ? 'bg-red-600 hover:bg-red-700' : 'bg-gray-300 cursor-not-allowed'}`}
          >
            {busy ? 'Saving…' : 'Confirm'}
          </button>
        </div>
      </div>
    </div>
  )
}
