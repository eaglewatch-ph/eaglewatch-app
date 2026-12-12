'use client'

import { useActionState, useState } from 'react'
import Link from 'next/link'
import { updateSASoundoff } from '../../actions'
import { TAP_ALWAYS } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { PhtDateTime } from '@/components/datetime/PhtDateTime'
import { isNextRedirect } from '@/lib/offline/queue-handlers'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { maybeDoneText, actionFailureText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'
import { UNSAVED_EDITS_TOAST_TEXT, noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'

const TYPES = [
  { value: 'start',   label: 'Start of Duty' },
  { value: 'end',     label: 'End of Duty' },
  { value: 'day_off', label: 'Day-Off' },
]

interface Props {
  id: string
  initialEntryType: string
  initialShift: string
  initialCities: string[]
  submittedAt: string
  /** sa_soundoff_edit_version read DB-side when the page loaded; the server refuses a save if the row moved on. */
  version: string
  cities: string[]
}

export default function EditSASoundoffForm({
  id,
  initialEntryType,
  initialShift,
  initialCities,
  submittedAt,
  version,
  cities,
}: Props) {
  const safeRefresh = useSafeRefresh()
  // Rule S: a REJECTED save (network drop, deploy, timeout) may have landed: fixed retry copy, a breadcrumb and one refresh so the form
  // re-reads the row (and its version). A returned { error } and the success redirect are not rejections.
  const [state, formAction, isPending] = useActionState(async (prev: { error?: string }, fd: FormData) => {
    try {
      const res = await updateSASoundoff(prev, fd)
      // The server answered: a returned error revalidates nothing, so a refresh owed from an earlier rejection runs now.
      if (noteServerReached() && res?.error) void safeRefresh({ message: UNSAVED_EDITS_TOAST_TEXT })
      return res
    } catch (e) {
      if (isNextRedirect(e)) throw e
      addBreadcrumbLazy('action.rejected', 'sa-soundoff:edit')
      if (!isSignedOutRejection(e)) void safeRefresh({ message: UNSAVED_EDITS_TOAST_TEXT })
      return { error: actionFailureText(e, maybeDoneText('Save', 'saved')) }
    }
  }, {})
  const [type, setType] = useState(initialEntryType)
  const [shift, setShift] = useState(initialShift)
  const [selectedCities, setSelectedCities] = useState<Set<string>>(new Set(initialCities))
  const [citySearch, setCitySearch] = useState('')

  const isDayOff = type === 'day_off'
  const inputCls = `w-full border border-gray-300 rounded-lg px-3 py-2 text-base focus:outline-none focus:ring-2 focus:ring-blue-500 ${TAP_ALWAYS}`

  function toggleCity(c: string) {
    setSelectedCities((prev) => {
      const next = new Set(prev)
      if (next.has(c)) next.delete(c); else next.add(c)
      return next
    })
  }

  return (
    <form action={formAction} className="space-y-6">
      <input type="hidden" name="id" value={id} />
      <input type="hidden" name="version" value={version} />

      <div className="bg-blue-50 border border-blue-200 rounded-lg px-4 py-3 text-xs text-blue-800">
        <span className="font-medium">Submitted:</span> <PhtDateTime value={submittedAt} preset="weekdayLong" /> (locked)
      </div>

      {/* Type */}
      <div>
        <label className="block text-sm font-medium text-gray-700 mb-1">
          Type <span className="text-red-500">*</span>
        </label>
        <div className="flex flex-col gap-2">
          {TYPES.map((opt) => (
            <label key={opt.value}
              className="flex items-center gap-3 border border-gray-300 rounded-lg px-4 py-3 cursor-pointer hover:bg-blue-50 has-[:checked]:border-blue-600 has-[:checked]:bg-blue-50">
              {/* tap-ok: the wrapping label is the real target — bumped to
                  py-3 (was py-2.5, ~40px) to clear 44px */}
              <input
                type="radio"
                name="entry_type"
                value={opt.value}
                required
                checked={type === opt.value}
                onChange={() => setType(opt.value)}
                className="text-blue-600"
              />
              <span className="text-sm font-medium text-gray-700">{opt.label}</span>
            </label>
          ))}
        </div>
      </div>

      {/* Shift — hidden for Day-Off */}
      {!isDayOff && (
        <div>
          <label className="block text-sm font-medium text-gray-700 mb-1">
            Shift <span className="text-red-500">*</span>
          </label>
          <div className="grid grid-cols-2 gap-3">
            {[
              { value: 'DS', label: 'Day Shift (DS)' },
              { value: 'NS', label: 'Night Shift (NS)' },
            ].map((opt) => (
              <label key={opt.value}
                className="flex items-center gap-2 border border-gray-300 rounded-lg px-4 py-3 cursor-pointer hover:bg-blue-50 has-[:checked]:border-blue-600 has-[:checked]:bg-blue-50">
                {/* tap-ok: the wrapping label is the real target — bumped to
                    py-3 (was py-2.5, ~40px) to clear 44px */}
                <input
                  type="radio"
                  name="shift"
                  value={opt.value}
                  required={!isDayOff}
                  checked={shift === opt.value}
                  onChange={() => setShift(opt.value)}
                  className="text-blue-600"
                />
                <span className="text-sm font-medium text-gray-700">{opt.label}</span>
              </label>
            ))}
          </div>
        </div>
      )}

      {/* Cities — hidden for Day-Off */}
      {!isDayOff && (
        <div>
          <div className="flex items-center justify-between mb-1">
            <label className="block text-sm font-medium text-gray-700">City</label>
            {selectedCities.size > 0 && (
              <span className="text-xs text-blue-600 font-medium">{selectedCities.size} selected</span>
            )}
          </div>
          {[...selectedCities].map((c) => (
            <input key={c} type="hidden" name="cities" value={c} />
          ))}
          <div className="border border-gray-300 rounded-xl overflow-hidden">
            <input
              type="text"
              enterKeyHint="search"
              value={citySearch}
              onChange={(e) => setCitySearch(e.target.value)}
              placeholder="Search city…"
              className={cn('w-full px-3 py-2 text-base border-b border-gray-200 focus:outline-none focus:ring-2 focus:ring-blue-500', TAP_ALWAYS)}
            />
            <div className="max-h-52 overflow-y-auto divide-y divide-gray-100">
              {(() => {
                const q = citySearch.trim().toLowerCase()
                const filtered = q ? cities.filter((c) => c.toLowerCase().includes(q)) : cities
                if (filtered.length === 0) {
                  return <p className="px-4 py-3 text-sm text-gray-400">No matching cities.</p>
                }
                return filtered.map((c) => {
                  const checked = selectedCities.has(c)
                  return (
                    <label
                      key={c}
                      className={`flex items-center gap-3 px-4 py-3 cursor-pointer ${
                        checked ? 'bg-blue-50' : 'hover:bg-gray-50'
                      }`}
                    >
                      {/* tap-ok: the wrapping label is the real target — bumped to
                          py-3 (was py-2, ~36px) to clear 44px */}
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={() => toggleCity(c)}
                        className="w-4 h-4 text-blue-600 rounded border-gray-300"
                      />
                      <span className={`text-sm ${checked ? 'font-medium text-blue-700' : 'text-gray-700'}`}>
                        {c}
                      </span>
                    </label>
                  )
                })
              })()}
            </div>
          </div>
        </div>
      )}

      {state?.error && (
        <p role="alert" className="text-sm text-red-600 font-medium bg-red-50 border border-red-200 rounded-lg px-4 py-3">
          {state.error}
        </p>
      )}

      <div className="flex gap-3 pt-2 border-t border-gray-100">
        <button
          type="submit"
          disabled={isPending}
          className={cn('px-4 py-2 bg-blue-600 hover:bg-blue-700 text-white text-sm font-medium rounded-lg disabled:opacity-50', TAP_ALWAYS)}
        >
          {isPending ? 'Saving…' : 'Save changes'}
        </button>
        <Link
          href={`/dashboard/reports/securityassistant/soundoff/${id}`}
          className={cn('inline-flex items-center px-4 py-2 text-sm text-gray-600 hover:text-gray-900', TAP_ALWAYS)}
        >
          Cancel
        </Link>
      </div>
    </form>
  )
}
