'use client'

// components/reports/CiEmailPreviewDialog.tsx
//
// "Preview email" — renders the REAL incident email body, exactly as the send
// path would build it, before anyone commits to sending it. Shared by all three
// compose surfaces (detail-page status panel, Resend panel, bulk send dialog).
//
// The body is rendered inside a SANDBOXED iframe rather than injected into the
// page. Two reasons, both load-bearing:
//   1. The email markup is a full inline-CSS document written for Gmail/Outlook.
//      Dropped into the app's DOM it would inherit Tailwind's preflight and look
//      nothing like the sent copy — a preview that lies is worse than none.
//   2. `summaryText` is user-authored. The template escapes it, but rendering
//      third-party-authored HTML inside the app's origin is not a risk worth
//      taking for a diagnostic. `sandbox` with no `allow-same-origin` gives it
//      an opaque origin and no script execution.
//
// Structure + a11y mirror components/arrival-soundoff/RecordArrivalModal.tsx
// (Escape closes, backdrop click closes, body-scroll lock, role="dialog" +
// aria-modal, focus trap). Don't invent a new modal shape.

import { useEffect, useRef, useState } from 'react'
import { isTopFocusTrap, useFocusTrap } from '@/lib/use-focus-trap'
import {
  getIncidentEmailPreview,
  type IncidentEmailPreviewData,
} from '@/app/dashboard/reports/securityassistant/critical-incident/actions'
import type { RecipientPrefs } from '@/lib/reports/incident-recipients'
import { TAP_MD, TAP_ICON_MD } from '@/lib/ui/tap-target'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { loadFailedText, actionFailureText } from '@/lib/ui/failure-text'

/** Preview widths. "Phone" is the narrow end of what mail clients render at;
 *  the template caps itself at 640px, which is the desktop case. */
const WIDTHS = { desktop: 680, phone: 380 } as const
type WidthKey = keyof typeof WIDTHS

type Props = {
  open: boolean
  onClose: () => void
  /** Which incident to render. */
  incidentId: string
  /** Live compose state, so the preview tracks what is currently typed/toggled
   *  rather than the saved defaults. Omitted → the incident's own auto-groups. */
  toRaw?: string
  ccRaw?: string
  bccRaw?: string
  groups?: RecipientPrefs
  /** Shown when the caller previews one incident out of a multi-incident
   *  selection — the recipients differ per incident, so the dialog has to say
   *  which one this is. */
  selectionNote?: string
}

type State =
  | { status: 'loading' }
  | { status: 'error'; message: string }
  | { status: 'ready'; data: IncidentEmailPreviewData }

export default function CiEmailPreviewDialog({
  open, onClose, incidentId, toRaw, ccRaw, bccRaw, groups, selectionNote,
}: Props) {
  const dialogRef = useRef<HTMLDivElement>(null)
  const [state, setState] = useState<State>({ status: 'loading' })
  const [width, setWidth] = useState<WidthKey>('desktop')
  const [copied, setCopied] = useState(false)

  useFocusTrap(open, dialogRef)

  // Escape closes + body-scroll lock while open.
  useEffect(() => {
    if (!open) return
    function onKey(e: KeyboardEvent) {
      // Only the top layer closes, and preventDefault marks the Escape as handled: this preview
      // opens ON TOP of the bulk dialog, which also listens on document and checks defaultPrevented.
      if (e.key !== 'Escape' || !isTopFocusTrap(dialogRef.current)) return
      e.preventDefault()
      onClose()
    }
    const prevOverflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    document.addEventListener('keydown', onKey)
    return () => {
      document.body.style.overflow = prevOverflow
      document.removeEventListener('keydown', onKey)
    }
  }, [open, onClose])

  // Re-fetch whenever the dialog opens or the compose state changes underneath
  // it. `cancelled` guards the late-resolve-after-close race.
  useEffect(() => {
    if (!open) return
    let cancelled = false
    setState({ status: 'loading' })
    getIncidentEmailPreview(incidentId, { toRaw, ccRaw, bccRaw, groups })
      .then((res) => {
        if (cancelled) return
        if (!res.ok || !res.data) {
          setState({ status: 'error', message: res.error ?? 'Could not build the preview.' })
          return
        }
        setState({ status: 'ready', data: res.data })
      })
      .catch((e) => {
        if (cancelled) return
        addBreadcrumbLazy('load.failed', 'ci-email-preview:build')
        setState({ status: 'error', message: actionFailureText(e, loadFailedText('the email preview')) })
      })
    return () => { cancelled = true }
  }, [open, incidentId, toRaw, ccRaw, bccRaw, groups])

  useEffect(() => {
    if (!copied) return
    const t = setTimeout(() => setCopied(false), 2000)
    return () => clearTimeout(t)
  }, [copied])

  if (!open) return null

  const data = state.status === 'ready' ? state.data : null

  async function copyHtml() {
    if (!data) return
    try {
      await navigator.clipboard.writeText(data.html)
      setCopied(true)
    } catch {
      // Clipboard unavailable (permissions / insecure context) — the button
      // just doesn't confirm. Same degradation as CopyRecipientsButton.
    }
  }

  return (
    <div
      // tap-ok: full-screen backdrop — click-anywhere-to-close, not a discrete tap target
      className="fixed inset-0 z-[60] flex items-center justify-center bg-black/50 p-4"
      onClick={onClose}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label="Email preview"
        className="flex w-full max-w-3xl max-h-[92dvh] flex-col overflow-hidden rounded-xl bg-white shadow-xl"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="flex items-start justify-between gap-3 border-b border-gray-200 px-5 py-3">
          <div className="min-w-0">
            <h3 className="text-base font-semibold text-gray-900">Email preview</h3>
            <p className="truncate text-xs text-gray-500">
              {data ? data.incidentLabel : 'Building the email…'}
            </p>
          </div>
          <div className="flex flex-shrink-0 items-center gap-2">
            <div className="flex rounded-lg border border-gray-300 p-0.5" role="group" aria-label="Preview width">
              {(Object.keys(WIDTHS) as WidthKey[]).map((k) => (
                <button
                  key={k}
                  type="button"
                  onClick={() => setWidth(k)}
                  aria-pressed={width === k}
                  className={`rounded px-2.5 py-1 text-xs font-medium capitalize transition-colors ${TAP_MD} ${
                    width === k ? 'bg-gray-900 text-white' : 'text-gray-600 hover:bg-gray-100'
                  }`}
                >
                  {k}
                </button>
              ))}
            </div>
            <button
              type="button"
              onClick={onClose}
              aria-label="Close preview"
              className={`rounded-lg px-2 py-1 text-gray-400 hover:bg-gray-100 hover:text-gray-700 inline-flex items-center justify-center ${TAP_ICON_MD}`}
            >
              ✕
            </button>
          </div>
        </div>

        {/* Envelope + body */}
        <div className="flex-1 overflow-y-auto bg-gray-100">
          {state.status === 'loading' && (
            <p className="px-5 py-10 text-center text-sm text-gray-500">Building the email…</p>
          )}
          {state.status === 'error' && (
            <p className="m-5 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700">
              {state.message}
            </p>
          )}
          {data && (
            <>
              <dl className="space-y-1 border-b border-gray-200 bg-white px-5 py-3 text-xs">
                <EnvelopeRow label="Subject" strong>{data.subject}</EnvelopeRow>
                <EnvelopeRow label="To">
                  {data.to.length > 0
                    ? data.to.join(', ')
                    : <span className="text-red-700">— nobody —</span>}
                </EnvelopeRow>
                {data.cc.length > 0 && <EnvelopeRow label="CC">{data.cc.join(', ')}</EnvelopeRow>}
                {data.bcc.length > 0 && <EnvelopeRow label="BCC">{data.bcc.join(', ')}</EnvelopeRow>}
              </dl>

              {data.wouldBeSkipped && (
                <p className="border-b border-amber-200 bg-amber-50 px-5 py-2 text-xs text-amber-900">
                  ⚠ This email has no <strong>To</strong> recipient, so the send would be skipped.
                  The body below still shows how it would look.
                </p>
              )}
              {data.shareLinkWouldMint && (
                <p className="border-b border-blue-200 bg-blue-50 px-5 py-2 text-xs text-blue-900">
                  A client contact is on this email, so the real send will add a
                  private <strong>&ldquo;View the incident report&rdquo;</strong> button with a
                  fresh public link. It is missing below (and the photos and videos do not link
                  to it here) because previewing must not create a real client link.
                </p>
              )}
              {selectionNote && (
                <p className="border-b border-gray-200 bg-gray-50 px-5 py-2 text-xs text-gray-600">
                  {selectionNote}
                </p>
              )}

              <div className="flex justify-center px-4 py-5">
                <iframe
                  title="Rendered email body"
                  // No `allow-same-origin`: the frame gets an opaque origin and
                  // cannot script, read cookies, or reach back into the app.
                  sandbox=""
                  srcDoc={data.html}
                  style={{ width: WIDTHS[width], height: 620 }}
                  className="rounded-lg border border-gray-300 bg-white shadow-sm"
                />
              </div>
            </>
          )}
        </div>

        {/* Footer */}
        <div className="flex items-center justify-between gap-3 border-t border-gray-200 px-5 py-3">
          <p className="text-xs text-gray-400">
            Built by the same code that sends the email — nothing is sent from this window. Pictures in copied HTML stop working
            after about 2 hours.
          </p>
          <div className="flex items-center gap-2">
            {data && (
              <button
                type="button"
                onClick={copyHtml}
                className={`rounded-lg border border-gray-300 px-3 py-1.5 text-xs font-medium text-gray-700 hover:bg-gray-50 ${TAP_MD}`}
              >
                {copied
                  ? <span role="status" aria-live="polite" aria-atomic="true">Copied ✓</span>
                  : 'Copy HTML'}
              </button>
            )}
            <button
              type="button"
              onClick={onClose}
              className={`rounded-lg bg-gray-900 px-4 py-1.5 text-xs font-medium text-white hover:bg-gray-800 ${TAP_MD}`}
            >
              Close
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}

function EnvelopeRow({ label, children, strong }: {
  label: string; children: React.ReactNode; strong?: boolean
}) {
  return (
    <div className="flex gap-2">
      <dt className="w-14 flex-shrink-0 text-gray-400">{label}</dt>
      <dd className={`min-w-0 break-words ${strong ? 'font-semibold text-gray-900' : 'text-gray-700'}`}>
        {children}
      </dd>
    </div>
  )
}
