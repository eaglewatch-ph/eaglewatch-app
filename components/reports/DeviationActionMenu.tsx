'use client'

import { useRef, useState, useTransition } from 'react'
import { useFocusTrap } from '@/lib/use-focus-trap'
import {
  recordDeviationReason,
  markForDiscipline,
  approveDeviation,
  type DeviationActionPayload,
} from '@/lib/deviations/actions'
import { TAP_MD } from '@/lib/ui/tap-target'
import { isNextRedirect } from '@/lib/offline/queue-handlers'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { actionFailureText, maybeDoneText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'
import { UNSAVED_EDITS_TOAST_TEXT, useSafeRefresh } from '@/lib/ui/safe-refresh'
import { formatPhtDateTime } from '@/lib/datetime/pht-datetime'

export type DeviationActionRecord = {
  id: string
  actionType: 'reason' | 'for_discipline' | 'approved'
  reason: string | null
  submittedByName: string
  submittedAt: string  // ISO
}

interface Props {
  payload: DeviationActionPayload
  /** Existing actions for this deviation, newest first. */
  actions?: DeviationActionRecord[]
  isAdmin: boolean
}

export default function DeviationActionMenu({ payload, actions = [], isAdmin }: Props) {
  const [open, setOpen] = useState(false)
  const [dialog, setDialog] = useState<null | 'reason' | 'approved'>(null)
  const [text, setText] = useState('')
  const [isPending, startTransition] = useTransition()
  const [error, setError] = useState<string | null>(null)
  const safeRefresh = useSafeRefresh()
  const dialogRef = useRef<HTMLDivElement>(null)
  useFocusTrap(!!dialog, dialogRef)

  const hasForDiscipline = actions.some((a) => a.actionType === 'for_discipline')
  const hasApproved      = actions.some((a) => a.actionType === 'approved')

  function close() {
    setDialog(null)
    setText('')
    setError(null)
  }

  function submitReason() {
    setError(null)
    startTransition(async () => {
      const res = await recordDeviationReason(payload, text)
      if ('error' in res) { setError(res.error); return }
      close()
    })
  }

  function submitApproved() {
    setError(null)
    startTransition(async () => {
      try {
        const res = await approveDeviation(payload, text)
        if ('error' in res) { setError(res.error); return }
        close()
      } catch (e) {
        // approveDeviation throws on an authorization denial (a right revoked while the dialog was open) and on a dropped call: the dialog stays open with the typed reason
        if (isNextRedirect(e)) return
        addBreadcrumbLazy('action.rejected', 'deviation:approve')
        setError(actionFailureText(e, maybeDoneText('Approve', 'approved')))
        if (!isSignedOutRejection(e)) void safeRefresh({ message: UNSAVED_EDITS_TOAST_TEXT })
      }
    })
  }

  function submitForDiscipline() {
    setError(null)
    startTransition(async () => {
      const res = await markForDiscipline(payload)
      if ('error' in res) { setError(res.error); return }
      setOpen(false)
    })
  }

  return (
    <>
      <span className="inline-flex items-center gap-1.5 flex-wrap relative">
        {hasApproved && (
          <span
            className="inline-flex items-center text-[10px] font-semibold px-1.5 py-0.5 rounded-full border bg-green-100 text-green-700 border-green-300"
            title={tooltipFor(actions, 'approved')}
          >
            Approved
          </span>
        )}
        {hasForDiscipline && (
          <span
            className="inline-flex items-center text-[10px] font-semibold px-1.5 py-0.5 rounded-full border bg-orange-100 text-orange-700 border-orange-300"
            title={tooltipFor(actions, 'for_discipline')}
          >
            For Discipline
          </span>
        )}

        <button
          type="button"
          onClick={() => setOpen((v) => !v)}
          disabled={isPending}
          className={`${TAP_MD} inline-flex items-center gap-1 px-2 py-0.5 rounded border border-gray-300 bg-white text-xs font-medium text-gray-700 hover:bg-gray-50 disabled:opacity-40 whitespace-nowrap`}
        >
          Action ▾
        </button>

        {open && (
          <>
            <button
              type="button"
              aria-label="Close menu"
              onClick={() => setOpen(false)}
              // tap-ok: full-screen backdrop — click-anywhere-to-close, not a discrete tap target
              className="fixed inset-0 z-30 cursor-default"
            />
            <div className="absolute right-0 top-full z-40 mt-1 w-44 rounded-md shadow-lg bg-white border border-gray-200 py-1">
              <button
                type="button"
                onClick={() => { setDialog('reason'); setOpen(false) }}
                className={`${TAP_MD} block w-full text-left px-3 py-1.5 text-sm text-gray-700 hover:bg-gray-50`}
              >
                + Reason
              </button>
              <button
                type="button"
                onClick={submitForDiscipline}
                disabled={isPending}
                className={`${TAP_MD} block w-full text-left px-3 py-1.5 text-sm text-orange-700 hover:bg-orange-50 disabled:opacity-40`}
              >
                ⚠ For Discipline
              </button>
              {isAdmin && (
                <button
                  type="button"
                  onClick={() => { setDialog('approved'); setOpen(false) }}
                  className={`${TAP_MD} block w-full text-left px-3 py-1.5 text-sm text-green-700 hover:bg-green-50`}
                >
                  ✓ Approve…
                </button>
              )}
            </div>
          </>
        )}
      </span>

      {dialog && (
        <div ref={dialogRef} className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/40" role="dialog" aria-modal="true">
          <div className="bg-white rounded-xl shadow-xl max-w-md w-full p-5 space-y-4">
            <h3 className="text-base font-semibold text-gray-900">
              {dialog === 'reason' ? 'Add reason' : 'Approve deviation'}
            </h3>
            <p className="text-sm text-gray-500">
              {dialog === 'reason'
                ? 'Notes about why this deviation occurred. Logged with your name and timestamp.'
                : 'Required: why is this deviation being approved? This is recorded as an audit trail.'}
            </p>
            <textarea
              value={text}
              onChange={(e) => setText(e.target.value)}
              rows={4}
              placeholder={dialog === 'reason' ? 'Reason for the deviation…' : 'Approval reason…'}
              className={`${TAP_MD} w-full px-3 py-2 rounded-lg border border-gray-300 text-base md:text-sm focus:outline-none focus:ring-2 focus:ring-blue-500`}
              autoFocus
            />
            {error && <p className="text-sm text-red-600">{error}</p>}
            <div className="flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={close}
                disabled={isPending}
                className={`${TAP_MD} px-3 py-1.5 rounded-lg text-sm font-medium text-gray-700 hover:bg-gray-100`}
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={dialog === 'reason' ? submitReason : submitApproved}
                disabled={isPending || !text.trim()}
                className={`${TAP_MD} px-3 py-1.5 rounded-lg text-sm font-medium text-white disabled:opacity-40 ${
                  dialog === 'approved'
                    ? 'bg-green-600 hover:bg-green-700'
                    : 'bg-blue-600 hover:bg-blue-700'
                }`}
              >
                {isPending ? 'Saving…' : dialog === 'approved' ? 'Approve' : 'Save'}
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  )
}

function tooltipFor(actions: DeviationActionRecord[], kind: 'for_discipline' | 'approved'): string {
  const a = actions.find((x) => x.actionType === kind)
  if (!a) return ''
  const when = formatPhtDateTime(new Date(a.submittedAt), 'medium', { hour12: false })
  if (kind === 'approved') {
    return `Approved by ${a.submittedByName} on ${when}${a.reason ? ` — ${a.reason}` : ''}`
  }
  return `Tagged by ${a.submittedByName} on ${when}`
}
