// app/dashboard/admin/reports/post-inspections/findings/EscalateFindingModal.tsx
'use client'

import { useEffect, useRef, useState } from 'react'
import { toast } from 'sonner'
import { useFocusTrap } from '@/lib/use-focus-trap'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'
import EmployeePicker from '@/components/pickers/EmployeePicker'
import { escalateFindingToIas, getFindingEscalationPrefill } from './actions'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { UNSAVED_EDITS_TOAST_TEXT, noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import { actionFailureText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'

type Prefill = Awaited<ReturnType<typeof getFindingEscalationPrefill>>

const ROLE_HINT: Record<string, string> = {
  guard: 'Suggested: the guard on the inspected post, from the DAR prefill.',
  filer: 'Suggested: the supervisor responsible for this round.',
}

export default function EscalateFindingModal({ findingId, onClose }: {
  findingId: string
  onClose: () => void
}) {
  const safeRefresh = useSafeRefresh()
  const [loading, setLoading] = useState(true)
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [data, setData] = useState<Extract<Prefill, { ok: true }>['data'] | null>(null)
  const [subjectId, setSubjectId] = useState<string>('')

  const dialogRef = useRef<HTMLDivElement>(null)
  useFocusTrap(true, dialogRef)

  useEffect(() => {
    let alive = true
    void (async () => {
      // Server actions REJECT (a deploy invalidates the action ids baked into open
      // tabs) — without the catch the dialog hangs on "Loading…" with no message.
      try {
        const res = await getFindingEscalationPrefill(findingId)
        if (!alive) return
        if ('error' in res) { setError(res.error); setLoading(false); return }
        setData(res.data)
        setSubjectId(res.data.subject?.employeeId ?? '')
        setLoading(false)
      } catch (e) {
        addBreadcrumbLazy('action.rejected', 'findings-escalate:prefill')
        if (!alive) return
        // Not the raw e.message (it can be a framework string like "Failed to find
        // Server Action"). Nothing was written — a prefill is read-only — so no refresh.
        setError(actionFailureText(e, "Couldn't load the finding — check your connection and try again."))
        setLoading(false)
      }
    })()
    return () => { alive = false }
  }, [findingId])

  useEffect(() => {
    const handler = (e: KeyboardEvent) => { if (e.key === 'Escape' && !submitting) onClose() }
    document.addEventListener('keydown', handler)
    const prevOverflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    return () => {
      document.removeEventListener('keydown', handler)
      document.body.style.overflow = prevOverflow
    }
  }, [submitting, onClose])

  async function onFile() {
    if (!subjectId) { setError('Pick who this case is filed against.'); return }
    setSubmitting(true)
    setError(null)
    // Every exit from this dialog (Cancel, Escape, backdrop) is gated on !submitting,
    // so a rejected action without this catch traps the admin on "Filing…" forever.
    // The try wraps ONLY the action await: a throw in the success handling below
    // (toast / the parent's onClose) is not a failed escalate, and must not land in
    // the catch — that would say "Escalate failed" and refresh a second time.
    let res: Awaited<ReturnType<typeof escalateFindingToIas>>
    try {
      res = await escalateFindingToIas({ findingId, subjectEmployeeId: subjectId })
    } catch (err) {
      addBreadcrumbLazy('action.rejected', 'findings-escalate:ias')
      // Rejected (network drop / deploy / crash) — the case may already be filed and
      // escalateFindingToIas does not revalidate: message, repaint once, stay open
      // (a retry is idempotent: alreadyExisted). Not the raw e.message.
      setError(actionFailureText(err, 'Escalate failed — check your connection and try again.'))
      setSubmitting(false)
      if (!isSignedOutRejection(err)) void safeRefresh({ message: UNSAVED_EDITS_TOAST_TEXT })
      return
    }
    // The server answered: a connection-lost toast the user followed is stale. A returned error revalidated nothing, so a refresh owed by an
    // earlier rejected attempt (the case may be filed) runs now; the ok path repaints below (bare, after a result).
    const refreshOwed = noteServerReached()
    if ('error' in res) {
      setError(res.error); setSubmitting(false)
      if (refreshOwed) void safeRefresh({ message: UNSAVED_EDITS_TOAST_TEXT })
      return
    }
    // Repaint first so a throwing toast can never skip the one load-bearing refresh. Awaited: onClose unmounts this modal, and a probe still
    // in flight at that moment would be cancelled and left to the settler instead of landing now.
    await safeRefresh({ message: UNSAVED_EDITS_TOAST_TEXT })
    toast.success(res.data.alreadyExisted
      ? `Already filed as ${res.data.blotterCaseNo}.`
      : `Filed as ${res.data.blotterCaseNo}.`)
    onClose()
  }

  return (
    // z-[90] (not z-50) to clear the Radix sheet's z-50 when this modal is opened
    // from inside SubmissionDrawer — matches AmendDialog's stacking in that file.
    <div
      // tap-ok: full-screen dismiss backdrop. `inset-0` is already the whole
      // viewport — there is nothing to grow, and it is not a control a thumb aims
      // for. The dialog's own buttons are the targets.
      className="fixed inset-0 z-[90] flex items-center justify-center bg-black/50 p-4"
      onClick={() => { if (!submitting) onClose() }}>
      <div
        ref={dialogRef}
        className="max-h-[88dvh] w-full max-w-lg overflow-y-auto rounded-xl bg-white p-5 shadow-xl"
        onClick={(e) => e.stopPropagation()}
        role="dialog"
        aria-modal="true"
        aria-labelledby="escalate-finding-title"
      >
        <h2 id="escalate-finding-title" className="text-base font-semibold text-gray-900">
          File discipline case
        </h2>
        <p className="mt-0.5 text-xs text-gray-500">
          A blotter number is allocated only when you confirm. Review the subject first.
        </p>

        {loading && <p className="mt-4 text-sm text-gray-500">Loading…</p>}

        {!loading && data && (
          <div className="mt-4 space-y-4">
            <div className="rounded-lg border border-gray-200 p-3">
              <p className="text-sm font-medium text-gray-900">{data.findingTitle}</p>
              <p className="mt-0.5 text-[11px] uppercase tracking-wide text-gray-500">
                {data.severity} · {data.kind.replace(/_/g, ' ')}
              </p>
            </div>

            <div>
              {/* No htmlFor — EmployeePicker renders no id-bearing input (matches
                  QuickFileGuardPicker's plain-label convention). */}
              <label className="text-xs font-medium text-gray-700">
                File against
              </label>
              <EmployeePicker
                name="escalate-subject"
                defaultValue={data.subject?.employeeId ?? ''}
                defaultLabel={data.subject?.fullName ?? ''}
                placeholder="Search by name or guard code…"
                onChange={(e) => setSubjectId(e?.id ?? '')}
              />
              <p className="mt-1 text-[11px] text-gray-500">
                {data.subject
                  ? ROLE_HINT[data.subject.role]
                  : 'No one could be attributed automatically — pick the subject.'}
              </p>
            </div>

            {data.narrative && (
              <div>
                <p className="text-xs font-medium text-gray-700">Incident description</p>
                <p className="mt-1 rounded-lg border border-gray-200 bg-gray-50 p-2 text-xs text-gray-700">
                  {data.narrative}
                </p>
              </div>
            )}
          </div>
        )}

        {error && <p className="mt-3 text-xs text-rose-600" role="alert">{error}</p>}

        <div className="mt-5 flex justify-end gap-2">
          <button type="button" onClick={onClose} disabled={submitting}
            className={cn('rounded-lg px-3 py-1.5 text-sm text-gray-600 hover:bg-gray-100 disabled:opacity-50', TAP_MD)}>
            Cancel
          </button>
          <button type="button" onClick={onFile} disabled={submitting || loading || !subjectId}
            className={cn('rounded-lg bg-rose-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-rose-700 disabled:opacity-50', TAP_MD)}>
            {submitting ? 'Filing…' : 'File case'}
          </button>
        </div>
      </div>
    </div>
  )
}
