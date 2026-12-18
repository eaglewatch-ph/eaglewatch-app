'use client'

import { useActionState, useId, useState } from 'react'
import Link from 'next/link'
import { submitProfileSetup } from './actions'
import { TAP_ALWAYS } from '@/lib/ui/tap-target'
import { Alert, AlertDescription } from '@/components/ui/alert'

const inputCls =
  `w-full text-sm border border-gray-300 rounded-lg px-3 py-2.5 focus:outline-none focus:ring-2 focus:ring-blue-500 ${TAP_ALWAYS}`

type Initial = {
  guard_code_input: string
  first_name: string
  middle_name: string
  last_name: string
  suffix: string
  contact_number: string
  /** The saved "I'm head-office staff" choice (edit mode shows it). */
  office_staff: boolean
}

export default function ProfileSetupForm({ userId, renderedStamp, email, initial, editing = false }: { userId: string; renderedStamp: string; email: string; initial: Initial; editing?: boolean }) {
  const [state, formAction, isPending] = useActionState(submitProfileSetup, {})
  // Head-office staff have no guard code: ticking this hides the field and drops its requirement. The field stays mounted but disabled, so it is never
  // sent and a typed code is still there if the box is unticked again.
  const [officeStaff, setOfficeStaff] = useState(initial.office_staff)
  const guardCodeHelpId = useId()
  const officeNoteId = useId()

  return (
    <div className="min-h-dvh bg-gray-50 py-6 px-4">
      <div className="max-w-md mx-auto bg-white rounded-2xl shadow-sm border border-gray-100 p-6">
        {editing ? (
          <>
            <h1 className="text-xl font-bold text-gray-900 mb-1">Edit your details</h1>
            <p className="text-sm text-gray-500 mb-6">
              Signed in as {email}. Fix anything that&apos;s wrong and save. We&apos;ll try to link your account automatically; if it needs review, an admin will check your updated details.
            </p>
          </>
        ) : (
          <>
            <h1 className="text-xl font-bold text-gray-900 mb-1">Welcome — let&apos;s set up your account</h1>
            {officeStaff ? (
              <>
                <p className="text-sm text-muted-foreground mb-1">
                  Confirm your details below ({email}). Head-office staff have no guard code to match.
                </p>
                <p className="text-xs text-muted-foreground mb-6">
                  An admin will review your account and set up your access.
                </p>
              </>
            ) : (
              <>
                <p className="text-sm text-gray-500 mb-1">
                  Confirm your Guard Code below ({email}). We&apos;ll match it to your
                  employee record so you can sign in.
                </p>
                <p className="text-xs text-gray-400 mb-6">
                  If we can&apos;t match your code, an admin will review your account.
                </p>
              </>
            )}
          </>
        )}

        <form action={formAction} className="space-y-4">
          <input type="hidden" name="rendered_for" value={userId} />
          <input type="hidden" name="rendered_stamp" value={renderedStamp} />
          <div hidden={officeStaff}>
            <label className="block text-sm font-medium text-gray-700 mb-1">
              Guard Code <span className="text-red-500">*</span>
            </label>
            <input
              type="text"
              name="guard_code_input"
              required={!officeStaff}
              disabled={officeStaff}
              defaultValue={initial.guard_code_input}
              placeholder="e.g. 12345"
              aria-describedby={guardCodeHelpId}
              className={inputCls}
            />
            <p id={guardCodeHelpId} className="mt-1 text-xs text-muted-foreground">
              Every security guard has a guard code. Don&apos;t know yours? Ask your supervisor or HR before you continue.
            </p>
          </div>
          <label className={`flex items-start gap-2 text-sm text-foreground ${TAP_ALWAYS}`}>
            {/* tap-ok: the wrapping <label> above carries TAP_ALWAYS and is the real target; a native checkbox is a replaced element and takes no slop */}
            <input
              type="checkbox"
              name="office_staff"
              value="1"
              checked={officeStaff}
              onChange={(e) => setOfficeStaff(e.target.checked)}
              aria-describedby={officeNoteId}
              className="mt-0.5 h-4 w-4 rounded border-border text-link focus:ring-blue-500"
            />
            <span>I work at the head office — I am not a security guard</span>
          </label>
          <p id={officeNoteId} className="-mt-2 text-xs text-muted-foreground">
            For office employees only (accounting, HR, admin). Guards: leave this unticked and enter your guard code.
          </p>
          {officeStaff && (
            <Alert role="status" className="border-warning-border bg-warning-surface text-warning-fg-strong">
              <AlertDescription className="text-warning-fg-strong">
                Security guards: untick this and type your guard code. Without it your account can&apos;t be matched to your employee record and you won&apos;t be able to use the app.
              </AlertDescription>
            </Alert>
          )}

          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="block text-sm font-medium text-gray-700 mb-1">
                First Name <span className="text-red-500">*</span>
              </label>
              <input
                type="text"
                name="first_name"
                required
                defaultValue={initial.first_name}
                className={inputCls}
              />
            </div>
            <div>
              <label className="block text-sm font-medium text-gray-700 mb-1">
                Middle Name
              </label>
              <input
                type="text"
                name="middle_name"
                defaultValue={initial.middle_name}
                className={inputCls}
              />
            </div>
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="block text-sm font-medium text-gray-700 mb-1">
                Last Name <span className="text-red-500">*</span>
              </label>
              <input
                type="text"
                name="last_name"
                required
                defaultValue={initial.last_name}
                className={inputCls}
              />
            </div>
            <div>
              <label className="block text-sm font-medium text-gray-700 mb-1">
                Suffix
              </label>
              <input
                type="text"
                name="suffix"
                defaultValue={initial.suffix}
                placeholder="Jr., Sr., III"
                className={inputCls}
              />
            </div>
          </div>

          <div>
            <label className="block text-sm font-medium text-gray-700 mb-1">
              Contact Number <span className="text-red-500">*</span>
            </label>
            <input
              type="tel"
              name="contact_number"
              required
              defaultValue={initial.contact_number}
              placeholder="09xxxxxxxxx"
              className={inputCls}
            />
          </div>

          {state?.error && (
            <p className="text-sm text-red-600 font-medium bg-red-50 border border-red-200 rounded-lg px-4 py-3">
              {state.error}
            </p>
          )}

          <button
            type="submit"
            disabled={isPending}
            className={`w-full py-3 bg-blue-600 text-white font-medium rounded-lg hover:bg-blue-700 disabled:opacity-50 ${TAP_ALWAYS}`}
          >
            {isPending ? (editing ? 'Saving…' : 'Submitting…') : (editing ? 'Save changes' : 'Submit for review')}
          </button>
          {editing && (
            <Link
              href="/pending"
              className={`block w-full text-center text-sm text-gray-500 hover:text-gray-800 hover:underline ${TAP_ALWAYS}`}
            >
              Cancel
            </Link>
          )}
        </form>
      </div>
    </div>
  )
}
