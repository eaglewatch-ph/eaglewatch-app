'use client'

import { useActionState, useState } from 'react'
import { TAP_MD, TAP_SELECT_MD } from '@/lib/ui/tap-target'

interface ReviewActionsProps {
  currentStatus: string
  action: (prevState: { error?: string; success?: boolean }, formData: FormData) => Promise<{ error?: string; success?: boolean }>
  notificationEmails?: string   // current global list (comma-separated)
  title?: string
  showNotes?: boolean
  isResolved?: boolean
}

const inputCls = `${TAP_MD} w-full border border-gray-300 rounded-lg px-3 py-2 text-base md:text-sm focus:outline-none focus:ring-2 focus:ring-blue-500`
// Split from inputCls: a <select> sizes with height, not min-height (WebKit
// ignores min-height on a select), so it cannot share the field constant above.
const selectCls = `${TAP_SELECT_MD} w-full border border-gray-300 rounded-lg px-3 py-2 text-base md:text-sm focus:outline-none focus:ring-2 focus:ring-blue-500`

export default function ReviewActions({
  currentStatus,
  action,
  notificationEmails = '',
  title = 'Admin Review',
  showNotes = true,
  isResolved = false,
}: ReviewActionsProps) {
  const [state, formAction, isPending] = useActionState(action, {})
  const [status, setStatus] = useState(currentStatus)

  const willSendEmail = status === 'reviewed'

  return (
    <form action={formAction} className="space-y-4 p-4 bg-gray-50 rounded-xl border border-gray-200">
      <p className="text-sm font-semibold text-gray-700">{title}</p>

      {/* Status selector */}
      <div>
        <label className="block text-xs font-medium text-gray-500 uppercase tracking-wide mb-1">Status</label>
        <select
          name="review_status"
          value={status}
          onChange={(e) => setStatus(e.target.value)}
          className={selectCls}
        >
          <option value="pending">Pending</option>
          <option value="reviewed" disabled={!isResolved}>
            {isResolved ? 'Review & Send Email' : 'Review & Send Email (resolve incident first)'}
          </option>
        </select>
        {!isResolved && (
          <p className="mt-1.5 text-xs text-amber-600">
            The incident must be marked as resolved before it can be reviewed and emailed.
          </p>
        )}
      </div>

      {/* Email recipients — shown when "Review & Send Email" is selected */}
      {willSendEmail && (
        <div className="bg-blue-50 border border-blue-200 rounded-lg p-3 space-y-2">
          <div className="flex items-center gap-2">
            <svg className="w-4 h-4 text-blue-600 flex-shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
              <path strokeLinecap="round" strokeLinejoin="round" d="M3 8l7.89 5.26a2 2 0 002.22 0L21 8M5 19h14a2 2 0 002-2V7a2 2 0 00-2-2H5a2 2 0 00-2 2v10a2 2 0 002 2z" />
            </svg>
            <p className="text-xs font-semibold text-blue-800">Email will be sent to these recipients</p>
          </div>
          <textarea
            name="notification_emails"
            rows={3}
            defaultValue={notificationEmails}
            placeholder="email1@example.com, email2@example.com"
            className={`${TAP_MD} w-full border border-blue-300 rounded-lg px-3 py-2 text-base md:text-sm focus:outline-none focus:ring-2 focus:ring-blue-500 bg-white`}
          />
          <p className="text-xs text-blue-600">Separate multiple addresses with commas. This list will be saved for future incidents.</p>
        </div>
      )}

      {/* Notes */}
      {showNotes && (
        <div>
          <label className="block text-xs font-medium text-gray-500 uppercase tracking-wide mb-1">Notes</label>
          <textarea name="reviewer_notes" rows={2} className={inputCls} placeholder="Optional review notes" />
        </div>
      )}

      {state?.error   && <p className="text-sm text-red-600 bg-red-50 border border-red-200 rounded-lg px-3 py-2">{state.error}</p>}
      {state?.success && (
        <p className="text-sm text-green-700 bg-green-50 border border-green-200 rounded-lg px-3 py-2">
          {willSendEmail ? 'Review saved & email sent.' : 'Status updated.'}
        </p>
      )}

      <button
        type="submit"
        disabled={isPending}
        className={`${TAP_MD} px-4 py-2 text-white text-sm font-medium rounded-lg disabled:opacity-50 transition-colors ${
          willSendEmail
            ? 'bg-blue-600 hover:bg-blue-700'
            : 'bg-gray-800 hover:bg-gray-900'
        }`}
      >
        {isPending ? 'Saving…' : willSendEmail ? 'Review & Send Email' : 'Save Status'}
      </button>
    </form>
  )
}
