'use client'

import { useActionState, useId, useMemo, useRef, useState } from 'react'
import type { IncidentStatus } from '@/types/reports'
import RecipientGroupToggles, { type RecipientGroupData } from '@/app/dashboard/reports/securityassistant/critical-incident/RecipientGroupToggles'
import CiEmailPreviewDialog from '@/components/reports/CiEmailPreviewDialog'
import type { RecipientPrefs, FixLinkKey } from '@/lib/reports/incident-recipients'
import { TAP_MD } from '@/lib/ui/tap-target'

interface Props {
  currentStatus: IncidentStatus
  isAdmin: boolean
  /** Enables the "Preview email" button. Omitted → the button is hidden. */
  incidentId?: string
  canResolve: boolean
  notificationEmails?: string
  /** Saved CC list, prefilled into the CC field. */
  notificationCc?: string
  /** Saved BCC list, prefilled into the BCC field. */
  notificationBcc?: string
  /** Resolved auto-added To recipients (reporting SA + ops mailbox). */
  alwaysToRecipients?: string[]
  /** Structured auto-recipient group data for RecipientGroupToggles (admin only). */
  autoRecipientData?: RecipientGroupData
  /** Remembered recipient group preferences (which groups are on/off, To vs CC). */
  recipientPrefs?: RecipientPrefs
  /** Deep-links to fix a missing/invalid address per category. */
  recipientFixLinks?: Partial<Record<FixLinkKey, string>>
  reviewerNotes?: string | null
  /** Undecided AI grammar suggestions on this report (0 / undefined = no nudge). */
  aiPendingCount?: number
  /** "Review suggestions" in the nudge: scroll to the panel (detail page) or open the report (queue sheet). */
  onReviewAi?: () => void
  action: (prev: { error?: string; success?: boolean; wrote?: boolean }, fd: FormData) => Promise<{ error?: string; success?: boolean; wrote?: boolean }>
}

const STATUS_CONFIG: Record<IncidentStatus, { label: string; active: string; inactive: string }> = {
  unresolved: {
    label: 'Unresolved',
    active:   'bg-red-100 border-red-400 text-red-800',
    inactive: 'bg-white border-gray-300 text-gray-500 hover:bg-gray-50',
  },
  resolved: {
    label: 'Resolved',
    active:   'bg-yellow-100 border-yellow-400 text-yellow-800',
    inactive: 'bg-white border-gray-300 text-gray-500 hover:bg-gray-50',
  },
  email_sent: {
    label: 'Reviewed & Email Sent',
    active:   'bg-green-100 border-green-400 text-green-800',
    inactive: 'bg-white border-gray-300 text-gray-500 hover:bg-gray-50',
  },
}

const ALL_STATUSES: IncidentStatus[] = ['unresolved', 'resolved', 'email_sent']

const inputCls = `w-full border border-gray-300 rounded-lg px-3 py-2 text-base md:text-sm focus:outline-none focus:ring-2 focus:ring-blue-500 ${TAP_MD}`

export default function StatusActions({
  currentStatus, isAdmin, incidentId, canResolve, notificationEmails = '', notificationCc = '', notificationBcc = '', alwaysToRecipients, autoRecipientData, recipientPrefs, recipientFixLinks, reviewerNotes, aiPendingCount = 0, onReviewAi, action,
}: Props) {
  const [state, formAction, isPending] = useActionState(action, {})
  // useId, never hand-typed ids: this form renders twice (detail page + quick-look sheet).
  const fieldId = useId()
  const ids = {
    resolution: `${fieldId}-resolution`, reviewer: `${fieldId}-reviewer`, statusLabel: `${fieldId}-status`,
    to: `${fieldId}-to`, cc: `${fieldId}-cc`, bcc: `${fieldId}-bcc`,
  }
  const [selected, setSelected] = useState<IncidentStatus>(currentStatus)
  const [toValue, setToValue] = useState(notificationEmails)
  const [ccValue, setCcValue] = useState(notificationCc)
  const [bccValue, setBccValue] = useState(notificationBcc)
  const [finalToCount, setFinalToCount] = useState<number | null>(null)
  const [groupPrefs, setGroupPrefs] = useState<RecipientPrefs | undefined>(recipientPrefs)
  const [previewOpen, setPreviewOpen] = useState(false)
  const adminFormRef = useRef<HTMLFormElement>(null)
  // "Send anyway" was pressed — let the next submit through. Deliberately NOT reset
  // afterwards: one acknowledgement per mount (a reload re-arms the nudge).
  const aiAckRef = useRef(false)
  const [showAiNudge, setShowAiNudge] = useState(false)

  // Compose-time bounce warning for the manual To/CC/BCC fields (spec §5,
  // warn-only): addresses known-bounced at load time, matched against
  // whatever is currently typed. Freshly-typed addresses not yet known to
  // the server are not covered.
  const manualBounced = useMemo(() => {
    const typed = [toValue, ccValue, bccValue].join(',').split(/[\s,;]+/).map((s) => s.trim().toLowerCase()).filter(Boolean)
    const set = new Set(typed)
    return (autoRecipientData?.bounced ?? []).filter((b) => set.has(b.email))
  }, [toValue, ccValue, bccValue, autoRecipientData])

  const willSendEmail = selected === 'email_sent'

  // Non-admin submitter: can toggle between unresolved ↔ resolved; locked once email_sent
  if (!isAdmin) {
    if (!canResolve || currentStatus === 'email_sent') return null
    const markingResolved = currentStatus === 'unresolved'
    return (
      <form action={formAction} className="bg-white border border-gray-200 rounded-xl p-5 space-y-3">
        <p className="text-sm font-semibold text-gray-700">Update Status</p>
        <input type="hidden" name="new_status" value={markingResolved ? 'resolved' : 'unresolved'} />
        {markingResolved && (
          <div>
            <label htmlFor={ids.resolution} className="block text-xs font-medium text-gray-500 uppercase tracking-wide mb-1">
              Resolution Notes <span className="text-gray-400 normal-case">(optional)</span>
            </label>
            <textarea
              id={ids.resolution}
              name="resolution_notes"
              rows={3}
              placeholder="Describe how the incident was resolved…"
              className={inputCls}
            />
          </div>
        )}
        {state.error   && <p className="text-xs text-red-600 bg-red-50 border border-red-200 rounded-lg px-3 py-2">{state.error}</p>}
        {state.success && <p className="text-xs text-emerald-700 bg-emerald-50 border border-emerald-200 rounded-lg px-3 py-2">{markingResolved ? 'Marked as resolved.' : 'Reopened as unresolved.'}</p>}
        <button
          type="submit"
          disabled={isPending}
          className={`flex items-center gap-2 px-4 py-2 text-white text-sm font-medium rounded-lg disabled:opacity-50 transition-colors ${TAP_MD} ${
            markingResolved ? 'bg-yellow-600 hover:bg-yellow-700' : 'bg-red-600 hover:bg-red-700'
          }`}
        >
          <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
            {markingResolved
              ? <path strokeLinecap="round" strokeLinejoin="round" d="M5 13l4 4L19 7" />
              : <path strokeLinecap="round" strokeLinejoin="round" d="M12 9v2m0 4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z" />
            }
          </svg>
          {isPending ? 'Saving…' : markingResolved ? 'Mark as Resolved' : 'Reopen as Unresolved'}
        </button>
      </form>
    )
  }

  // Admin: status picker (filtered by currentStatus) + reviewer notes + email panel
  // Once email_sent, the case is locked — only show a notice.
  if (currentStatus === 'email_sent') {
    return (
      <div className="p-4 bg-gray-50 rounded-xl border border-gray-200 text-sm text-gray-500">
        This incident has been reviewed and emailed. Status is locked.
      </div>
    )
  }

  const visibleStatuses: IncidentStatus[] = currentStatus === 'unresolved'
    ? ['unresolved', 'resolved']
    : ALL_STATUSES

  return (
    <form
      ref={adminFormRef}
      action={formAction}
      onSubmit={(e) => {
        // 2026-10 AI grammar (3a, owner decision 5): sending the client email with
        // undecided suggestions asks once; "Send anyway" goes through.
        if (selected === 'email_sent' && aiPendingCount > 0 && !aiAckRef.current) {
          e.preventDefault()
          setShowAiNudge(true)
        }
      }}
      className="space-y-4 p-4 bg-gray-50 rounded-xl border border-gray-200"
    >
      <p className="text-sm font-semibold text-gray-700">Update Status</p>
      <input type="hidden" name="new_status" value={selected} />

      <div>
        <span id={ids.statusLabel} className="block text-xs font-medium text-gray-500 uppercase tracking-wide mb-2">Status</span>
        <div className="flex gap-2 flex-wrap" role="group" aria-labelledby={ids.statusLabel}>
          {visibleStatuses.map((s) => {
            const cfg = STATUS_CONFIG[s]
            return (
              <button
                key={s}
                type="button"
                aria-pressed={selected === s}
                onClick={() => setSelected(s)}
                className={`px-4 py-1.5 rounded-lg text-xs font-semibold border transition-colors ${TAP_MD} ${selected === s ? cfg.active : cfg.inactive}`}
              >
                {cfg.label}
              </button>
            )
          })}
        </div>
      </div>

      {/* Reviewer Notes — always visible for admin */}
      <div>
        <label htmlFor={ids.reviewer} className="block text-xs font-medium text-gray-500 uppercase tracking-wide mb-1">
          Reviewer Notes <span className="text-gray-400 normal-case">(optional)</span>
        </label>
        <textarea
          id={ids.reviewer}
          name="reviewer_notes"
          rows={2}
          defaultValue={reviewerNotes ?? ''}
          placeholder="Internal notes for this review…"
          className={inputCls}
        />
      </div>

      {/* Email panel — only when Email Sent selected */}
      {willSendEmail && (
        <div className="bg-green-50 border border-green-200 rounded-lg p-3 space-y-2">
          <div className="flex items-center gap-2">
            <svg aria-hidden="true" className="w-4 h-4 text-green-700 flex-shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
              <path strokeLinecap="round" strokeLinejoin="round" d="M3 8l7.89 5.26a2 2 0 002.22 0L21 8M5 19h14a2 2 0 002-2V7a2 2 0 00-2-2H5a2 2 0 00-2 2v10a2 2 0 002 2z" />
            </svg>
            <label htmlFor={ids.to} className="text-xs font-semibold text-green-800">Email will be sent to these recipients (To)</label>
          </div>
          <textarea
            id={ids.to}
            name="notification_emails"
            rows={3}
            value={toValue}
            onChange={(e) => setToValue(e.target.value)}
            placeholder="email1@example.com, email2@example.com"
            className={`w-full border border-green-300 rounded-lg px-3 py-2 text-base md:text-sm focus:outline-none focus:ring-2 focus:ring-green-500 bg-white ${TAP_MD}`}
          />
          <label htmlFor={ids.cc} className="block text-xs font-semibold text-green-800 pt-1">CC <span className="font-normal normal-case text-green-700">(optional)</span></label>
          <textarea
            id={ids.cc}
            name="cc_emails"
            rows={2}
            value={ccValue}
            onChange={(e) => setCcValue(e.target.value)}
            placeholder="cc1@example.com, cc2@example.com"
            className={`w-full border border-green-300 rounded-lg px-3 py-2 text-base md:text-sm focus:outline-none focus:ring-2 focus:ring-green-500 bg-white ${TAP_MD}`}
          />
          <label htmlFor={ids.bcc} className="block text-xs font-semibold text-green-800 pt-1">BCC <span className="font-normal normal-case text-green-700">(optional)</span></label>
          <textarea
            id={ids.bcc}
            name="bcc_emails"
            rows={2}
            value={bccValue}
            onChange={(e) => setBccValue(e.target.value)}
            placeholder="bcc1@example.com, bcc2@example.com"
            className={`w-full border border-green-300 rounded-lg px-3 py-2 text-base md:text-sm focus:outline-none focus:ring-2 focus:ring-green-500 bg-white ${TAP_MD}`}
          />
          <p className="text-xs text-green-700">Separate with commas. All three lists are saved for future incidents.</p>
          {manualBounced.length > 0 ? (
            <p className="text-xs text-red-700">
              ⚠ {manualBounced.map((b) => b.email).join(', ')} previously hard-bounced — the email may not be received.
            </p>
          ) : null}
          {autoRecipientData && recipientPrefs ? (
            <RecipientGroupToggles
              data={autoRecipientData}
              initialPrefs={recipientPrefs}
              manualTo={toValue}
              manualCc={ccValue}
              manualBcc={bccValue}
              fixLinks={recipientFixLinks ?? {}}
              onPreviewChange={setFinalToCount}
              onPrefsChange={setGroupPrefs}
            />
          ) : alwaysToRecipients && alwaysToRecipients.length > 0 ? (
            <div className="text-xs text-green-800 bg-green-100/60 border border-green-200 rounded-md px-2.5 py-1.5">
              <span className="font-semibold">Always added to To:</span>{' '}
              {alwaysToRecipients.join(', ')}
              <span className="text-green-700"> — the reporting SA and the ops mailbox.</span>
            </div>
          ) : (
            <p className="text-xs text-green-700">Always added to <strong>To</strong>: the reporting SA and the ops mailbox.</p>
          )}
        </div>
      )}

      {state.error   && <p className="text-sm text-red-600 bg-red-50 border border-red-200 rounded-lg px-3 py-2">{state.error}</p>}
      {state.success && (
        <p className="text-sm text-green-700 bg-green-50 border border-green-200 rounded-lg px-3 py-2">
          {willSendEmail ? 'Status updated & email sent.' : 'Status updated.'}
        </p>
      )}

      {showAiNudge && selected === 'email_sent' && aiPendingCount > 0 && (
        <div role="alert" className="space-y-2 rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900">
          <p>
            {aiPendingCount} AI grammar suggestion{aiPendingCount === 1 ? '' : 's'} on this report {aiPendingCount === 1 ? "hasn't" : "haven't"} been reviewed — send anyway?
          </p>
          <div className="flex flex-wrap gap-2">
            {onReviewAi && (
              <button
                type="button"
                onClick={() => { setShowAiNudge(false); onReviewAi() }}
                className={`rounded-md border border-amber-300 bg-white px-3 py-1.5 text-xs font-medium ${TAP_MD}`}
              >
                Review suggestions
              </button>
            )}
            <button
              type="button"
              onClick={() => { aiAckRef.current = true; setShowAiNudge(false); adminFormRef.current?.requestSubmit() }}
              className={`rounded-md bg-amber-700 px-3 py-1.5 text-xs font-medium text-white ${TAP_MD}`}
            >
              Send anyway
            </button>
          </div>
        </div>
      )}

      <div className="flex items-center gap-2">
        <button
          type="submit"
          disabled={isPending || (selected === 'email_sent' && finalToCount === 0)}
          className={`px-4 py-2 text-white text-sm font-medium rounded-lg disabled:opacity-50 transition-colors ${TAP_MD} ${
            willSendEmail ? 'bg-green-700 hover:bg-green-800' : 'bg-gray-800 hover:bg-gray-900'
          }`}
        >
          {isPending ? 'Saving…' : willSendEmail ? 'Save & Send Email' : 'Save Status'}
        </button>
        {/* Only while an email is actually pending — previewing a status change
            that sends nothing would be meaningless. type="button" is
            load-bearing inside a <form>. */}
        {incidentId && willSendEmail && (
          <button
            type="button"
            onClick={() => setPreviewOpen(true)}
            className={`px-3 py-2 border border-gray-300 bg-white text-gray-700 text-sm font-medium rounded-lg hover:bg-gray-50 ${TAP_MD}`}
          >
            Preview email
          </button>
        )}
      </div>

      {incidentId && (
        <CiEmailPreviewDialog
          open={previewOpen}
          onClose={() => setPreviewOpen(false)}
          incidentId={incidentId}
          toRaw={toValue}
          ccRaw={ccValue}
          bccRaw={bccValue}
          groups={groupPrefs}
        />
      )}
    </form>
  )
}
