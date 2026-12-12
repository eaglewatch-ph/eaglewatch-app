'use client'

import { useActionState, useId, useMemo, useState } from 'react'
import { Textarea } from '@/components/ui/textarea'
import RecipientGroupToggles, { type RecipientGroupData } from '@/app/dashboard/reports/securityassistant/critical-incident/RecipientGroupToggles'
import CiEmailPreviewDialog from '@/components/reports/CiEmailPreviewDialog'
import type { RecipientPrefs, FixLinkKey } from '@/lib/reports/incident-recipients'
import { TAP_MD } from '@/lib/ui/tap-target'

/**
 * Admin-only "Resend Email" panel for an already-emailed Critical Incident.
 * Shared by the detail page and the quick-look sheet. `action` is the
 * `resendIncidentEmail` server action bound to the incident id.
 */
export default function ResendEmailForm({
  incidentId,
  notificationEmails,
  notificationCc = '',
  notificationBcc = '',
  alwaysToRecipients,
  autoRecipientData,
  recipientPrefs,
  recipientFixLinks,
  action,
}: {
  /** Enables the "Preview email" button. Omitted → the button is hidden. */
  incidentId?: string
  notificationEmails: string
  notificationCc?: string
  notificationBcc?: string
  alwaysToRecipients?: string[]
  /** Structured auto-recipient group data for RecipientGroupToggles (admin only). */
  autoRecipientData?: RecipientGroupData
  /** Remembered recipient group preferences (which groups are on/off, To vs CC). */
  recipientPrefs?: RecipientPrefs
  /** Deep-links to fix a missing/invalid address per category. */
  recipientFixLinks?: Partial<Record<FixLinkKey, string>>
  action: (prev: { error?: string; success?: boolean; emailError?: string }, fd: FormData) => Promise<{ error?: string; success?: boolean; emailError?: string }>
}) {
  const [state, formAction, isPending] = useActionState(action, {})
  const [open, setOpen] = useState(false)
  // useId, never hand-typed ids: this form renders twice (detail page + quick-look sheet).
  const fieldId = useId()
  const [toValue, setToValue] = useState(notificationEmails)
  const [ccValue, setCcValue] = useState(notificationCc)
  const [bccValue, setBccValue] = useState(notificationBcc)
  const [finalToCount, setFinalToCount] = useState<number | null>(null)
  const [groupPrefs, setGroupPrefs] = useState<RecipientPrefs | undefined>(recipientPrefs)
  const [previewOpen, setPreviewOpen] = useState(false)

  // Compose-time bounce warning for the manual To/CC/BCC fields (spec §5,
  // warn-only): addresses known-bounced at load time, matched against
  // whatever is currently typed. Freshly-typed addresses not yet known to
  // the server are not covered.
  const manualBounced = useMemo(() => {
    const typed = [toValue, ccValue, bccValue].join(',').split(/[\s,;]+/).map((s) => s.trim().toLowerCase()).filter(Boolean)
    const set = new Set(typed)
    return (autoRecipientData?.bounced ?? []).filter((b) => set.has(b.email))
  }, [toValue, ccValue, bccValue, autoRecipientData])

  return (
    <div className="bg-white rounded-xl border border-gray-200 p-4 space-y-3">
      <div className="flex items-center justify-between">
        <p className="text-sm font-semibold text-gray-700">Resend Email</p>
        <button type="button" aria-expanded={open} onClick={() => setOpen(v => !v)}
          className={`text-xs text-blue-600 hover:underline ${TAP_MD}`}>{open ? 'Hide' : 'Show'}</button>
      </div>
      {open && (
        <form action={formAction} className="space-y-3">
          <div>
            <label htmlFor={`${fieldId}-to`} className="block text-xs font-medium text-gray-500 mb-1">To</label>
            <Textarea
              id={`${fieldId}-to`}
              name="notification_emails"
              value={toValue}
              onChange={(e) => setToValue(e.target.value)}
              placeholder="email1@example.com, email2@example.com"
            />
          </div>
          <div>
            <label htmlFor={`${fieldId}-cc`} className="block text-xs font-medium text-gray-500 mb-1">CC <span className="font-normal text-gray-400">(optional)</span></label>
            <Textarea
              id={`${fieldId}-cc`}
              name="cc_emails"
              value={ccValue}
              onChange={(e) => setCcValue(e.target.value)}
              placeholder="cc1@example.com, cc2@example.com"
            />
          </div>
          <div>
            <label htmlFor={`${fieldId}-bcc`} className="block text-xs font-medium text-gray-500 mb-1">BCC <span className="font-normal text-gray-400">(optional)</span></label>
            <Textarea
              id={`${fieldId}-bcc`}
              name="bcc_emails"
              value={bccValue}
              onChange={(e) => setBccValue(e.target.value)}
              placeholder="bcc1@example.com, bcc2@example.com"
            />
          </div>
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
            <p className="text-xs text-gray-500">Resends to the listed recipients. <span className="font-medium text-gray-600">Always added to To:</span> {alwaysToRecipients.join(', ')} (reporting SA + ops mailbox).</p>
          ) : (
            <p className="text-xs text-gray-400">Resends the incident email to the listed recipients. Always added to To: the reporting SA and the ops mailbox.</p>
          )}
          {state.error   && <p className="text-xs text-red-600">{state.error}</p>}
          {state.success && state.emailError && <p className="text-xs text-amber-700">Saved, but the email could <strong>not</strong> be delivered: {state.emailError}</p>}
          {state.success && !state.emailError && <p className="text-xs text-green-700">Email resent successfully.</p>}
          <div className="flex items-center gap-2">
            <button type="submit" disabled={isPending || finalToCount === 0}
              className={`px-4 py-1.5 bg-blue-600 text-white text-sm font-medium rounded-lg hover:bg-blue-700 disabled:opacity-50 ${TAP_MD}`}>
              {isPending ? 'Sending…' : 'Resend Email'}
            </button>
            {incidentId && (
              // type="button" is load-bearing — inside a <form>, a bare button
              // defaults to type="submit" and would fire the resend.
              <button type="button" onClick={() => setPreviewOpen(true)}
                className={`px-3 py-1.5 border border-gray-300 text-gray-700 text-sm font-medium rounded-lg hover:bg-gray-50 ${TAP_MD}`}>
                Preview email
              </button>
            )}
          </div>
        </form>
      )}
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
    </div>
  )
}
