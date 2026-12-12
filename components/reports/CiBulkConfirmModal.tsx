'use client'

// components/reports/CiBulkConfirmModal.tsx
//
// The CI dashboard's batch confirm dialog: Mark Resolved / Review & email /
// Resend. Structure and a11y mirror components/arrival-soundoff/RecordArrivalModal.tsx
// and CiEmailPreviewDialog.tsx: role="dialog" + aria-modal + aria-labelledby,
// useFocusTrap, body-scroll lock, and Escape and backdrop close unless a send is in flight.
//
// Deliberately NOT the Radix ui/dialog. CiEmailPreviewDialog (also hand-built
// on useFocusTrap) opens ON TOP of this dialog as a sibling. Radix's FocusScope
// would drag focus back out of the preview, and its outside-pointer handler would
// treat a click inside the preview as "outside" and close this dialog under
// it. The shadcn DialogContent's translate centring also turns it into the
// containing block for position:fixed children. The shared useFocusTrap stack
// already handles the nesting: the innermost trap owns Tab, and isTopFocusTrap()
// below keeps one Escape from closing both layers.

import { useEffect, useId, useRef } from 'react'
import { isTopFocusTrap, useFocusTrap } from '@/lib/use-focus-trap'
import { Textarea } from '@/components/ui/textarea'
import { TAP_MD } from '@/lib/ui/tap-target'
import { tooManySelected } from '@/lib/critical-incidents/status-transition'
import { ciBulkCap, type CiBulkModalMode } from '@/lib/critical-incidents/bulk-summary'

type Props = {
  mode: CiBulkModalMode
  /** How many incidents are selected (the dialog refuses above the mode's cap). */
  count: number
  /** A run is in flight: every control is off and Escape and the backdrop do nothing. */
  pending: boolean
  /** The action's { error }, shown in the dialog (it stays open for a retry). */
  error: string | null
  /** An extra reason the confirm button is off (e.g. nobody to email). */
  confirmBlocked?: boolean
  onConfirm: () => void
  onCancel: () => void
  /** Email modes only: opens the email preview on top of this dialog. */
  onPreview?: (() => void) | null
  /** Compose fields (email modes). Hidden when over the cap, since nothing can be sent. */
  children?: React.ReactNode
}

export default function CiBulkConfirmModal({
  mode, count, pending, error, confirmBlocked = false, onConfirm, onCancel, onPreview, children,
}: Props) {
  const dialogRef = useRef<HTMLDivElement>(null)
  const titleId = useId()
  const cap = ciBulkCap(mode)
  const overCap = count > cap
  const s = count === 1 ? '' : 's'

  useFocusTrap(true, dialogRef)

  // Body-scroll lock for as long as the dialog is mounted.
  useEffect(() => {
    const prevOverflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    return () => { document.body.style.overflow = prevOverflow }
  }, [])

  // Escape cancels, but only when idle and only when this is the top layer.
  // With the email preview open on top, the preview's own Escape closes the
  // preview and this dialog stays.
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (e.key !== 'Escape' || e.defaultPrevented || pending) return
      if (!isTopFocusTrap(dialogRef.current)) return
      onCancel()
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [pending, onCancel])

  const title = mode === 'resolved'
    ? `Mark ${count} incident${s} resolved?`
    : mode === 'resend'
    ? `Resend the incident email for ${count} reviewed incident${s}?`
    : `Review & email ${count} incident${s}?`

  const confirmLabel = pending ? 'Working…'
    : mode === 'email_sent' ? `Send ${count} email${s}`
    : mode === 'resend' ? `Resend ${count} email${s}`
    : 'Mark Resolved'

  return (
    <div
      // tap-ok: full-screen backdrop — click-anywhere-to-close, not a discrete tap target
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4"
      onClick={() => { if (!pending) onCancel() }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        className="w-full max-w-lg max-h-[90dvh] overflow-y-auto rounded-xl bg-white p-5 shadow-xl space-y-4"
        onClick={(e) => e.stopPropagation()}
      >
        <h3 id={titleId} className="text-base font-semibold text-gray-900">{title}</h3>
        {mode === 'resolved' ? (
          <p className="text-sm text-gray-600">
            This moves the selected active incident{s} to <strong>Resolved &amp; Pending Review</strong>. You can send the review email afterwards.
          </p>
        ) : mode === 'resend' ? (
          <p className="text-sm text-gray-600">
            This resends one email per incident to the recipients below. Status will not change.
          </p>
        ) : (
          <p className="text-sm text-gray-600">
            This marks {count === 1 ? 'it' : 'them'} as reviewed and <strong>sends one email per incident</strong> to the recipients below. This can&apos;t be undone. An incident whose email can&apos;t be sent stays in Resolved &amp; Pending Review.
          </p>
        )}

        {overCap ? (
          <p role="alert" className="text-sm text-amber-900 bg-amber-50 border border-amber-200 rounded-md px-3 py-2">
            {tooManySelected(count, cap, mode !== 'resolved')}
          </p>
        ) : children}

        {error && (
          <p role="alert" className="text-sm text-red-600 bg-red-50 border border-red-200 rounded-md px-3 py-2">{error}</p>
        )}

        <div className="flex justify-end gap-2 pt-1">
          {/* A bulk send is N emails with N different recipient sets, so a
              preview can only ever show one of them. It is still worth
              having: the BODY (layout, photos, risk band) is what this
              checks, and that has the same shape for every incident. The
              preview dialog labels which incident it is showing. */}
          {onPreview && !overCap && (
            <button type="button" onClick={onPreview} disabled={pending}
              className={`mr-auto px-3 py-2 text-sm font-medium text-gray-700 border border-gray-300 rounded-lg hover:bg-gray-50 disabled:opacity-50 ${TAP_MD}`}>
              Preview email
            </button>
          )}
          <button type="button" onClick={onCancel} disabled={pending}
            className={`px-4 py-2 text-sm text-gray-600 rounded-lg hover:bg-gray-100 disabled:opacity-50 ${TAP_MD}`}>Cancel</button>
          <button type="button" onClick={onConfirm}
            disabled={pending || overCap || confirmBlocked}
            className={`px-4 py-2 text-sm font-medium text-white rounded-lg disabled:opacity-50 disabled:cursor-not-allowed ${TAP_MD} ${mode === 'email_sent' ? 'bg-green-600 hover:bg-green-700' : 'bg-blue-600 hover:bg-blue-700'}`}>
            {confirmLabel}
          </button>
        </div>
      </div>
    </div>
  )
}

/** To / CC / BCC boxes for the email modes. Each <label> points at its box (useId). */
export function CiBulkRecipientFields({ to, cc, bcc, onTo, onCc, onBcc }: {
  to: string; cc: string; bcc: string
  onTo: (v: string) => void; onCc: (v: string) => void; onBcc: (v: string) => void
}) {
  const id = useId()
  return (
    <>
      <div>
        <label htmlFor={`${id}-to`} className="block text-xs font-medium text-gray-500 mb-1">To (comma-separated)</label>
        <Textarea id={`${id}-to`} value={to} onChange={(e) => onTo(e.target.value)} placeholder="email1@example.com, email2@example.com" />
      </div>
      <div>
        <label htmlFor={`${id}-cc`} className="block text-xs font-medium text-gray-500 mb-1">CC <span className="font-normal text-gray-400">(optional)</span></label>
        <Textarea id={`${id}-cc`} value={cc} onChange={(e) => onCc(e.target.value)} placeholder="cc1@example.com, cc2@example.com" />
      </div>
      <div>
        <label htmlFor={`${id}-bcc`} className="block text-xs font-medium text-gray-500 mb-1">BCC <span className="font-normal text-gray-400">(optional)</span></label>
        <Textarea id={`${id}-bcc`} value={bcc} onChange={(e) => onBcc(e.target.value)} placeholder="bcc1@example.com, bcc2@example.com" />
      </div>
    </>
  )
}
