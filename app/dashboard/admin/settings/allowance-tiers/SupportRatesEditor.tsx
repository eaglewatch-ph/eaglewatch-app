// app/dashboard/admin/settings/allowance-tiers/SupportRatesEditor.tsx
'use client'

import { useState, useTransition } from 'react'
import { saveSupportRates } from './actions'
import { SUPPORT_POSITIONS } from '@/lib/allowance/types'
import type { SupportRates } from '@/lib/allowance/support-rates'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { useResetTimer } from '@/lib/hooks/use-reset-timer'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { isNextRedirect } from '@/lib/offline/queue-handlers'
import { UNSAVED_EDITS_TOAST_TEXT, noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import { actionFailureText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'

interface Props {
  rates: SupportRates
  canEdit?: boolean
}

export default function SupportRatesEditor({ rates, canEdit = true }: Props) {
  const positions = [...SUPPORT_POSITIONS]
  const [draft, setDraft] = useState<Record<string, string>>(
    Object.fromEntries(positions.map((p) => [p, rates[p] ?? ''])),
  )
  const [error, setError] = useState<string | null>(null)
  const [savedMsg, setSavedMsg] = useState<string | null>(null)
  const savedMsgTimer = useResetTimer()
  const [isPending, startTransition] = useTransition()
  const safeRefresh = useSafeRefresh()

  const handleSave = () => {
    savedMsgTimer.cancel()
    setError(null); setSavedMsg(null)
    // saveSupportRates no longer revalidatePath: this handler is the one repaint. The action upserts
    // before it deletes cleared keys, so a returned error (or a rejection) can follow a committed
    // write: repaint on those paths too (a returned error repaints probed, in the finally; a REJECTION repaints probed, h34, with the unsaved-edits wording).
    startTransition(async () => {
      let repaint = false
      try {
        const result = await saveSupportRates(draft)
        noteServerReached() // the server answered: drop a stale connection toast; every path below repaints (an owed refresh included)
        if ('error' in result) { setError(result.error); repaint = true; return }
        setSavedMsg('Saved.')
        await safeRefresh({ startTransition }) // awaited: the form stays locked until the refreshed page lands
        savedMsgTimer.after(() => setSavedMsg(null), 2500)
      } catch (e) {
        if (isNextRedirect(e)) return
        addBreadcrumbLazy('action.rejected', 'allowance-tiers:save-support-rates')
        setError(actionFailureText(e, 'Save failed — check your connection and try again. The rates may already be saved.'))
        // Awaited inside the transition: the form stays locked until the refresh is decided.
        if (!isSignedOutRejection(e)) await safeRefresh({ message: UNSAVED_EDITS_TOAST_TEXT })
      } finally {
        // a returned error (the action answered): the form still holds the user's edits, so a failed probe says "your changes are still here"
        if (repaint) await safeRefresh({ startTransition, message: UNSAVED_EDITS_TOAST_TEXT })
      }
    })
  }

  return (
    <section className="mt-10">
      <h2 className="text-base font-semibold text-gray-900 mb-1">Support role rates</h2>
      <p className="text-sm text-gray-500 mb-4">
        Support roles (Safety Marshal, CCTV) are <span className="font-medium">not tier-paid</span> — they
        hold a fixed post, so there is no headcount to look up. Set the house rate here so the office
        isn&apos;t retyping it at every detachment. A site that pays something different still overrides
        it on that detachment&apos;s Allowance table, and the override always wins.
        Leave a field blank to clear the default.
      </p>

      <div className="border border-gray-200 rounded-lg overflow-hidden">
        <table className="w-full text-sm">
          <thead className="bg-gray-50">
            <tr>
              <th scope="col" className="text-left font-medium text-gray-600 px-4 py-2">Role</th>
              <th scope="col" className="text-right font-medium text-gray-600 px-4 py-2 w-56">Default standard (₱)</th>
            </tr>
          </thead>
          <tbody>
            {positions.map((p) => (
              <tr key={p} className="border-t border-gray-100">
                <td className="px-4 py-2 text-gray-800">{p}</td>
                <td className="px-4 py-2">
                  <label htmlFor={`support-rate-${p}`} className="sr-only">Default standard allowance for {p}</label>
                  <input
                    id={`support-rate-${p}`}
                    type="text"
                    inputMode="decimal"
                    autoComplete="off"
                    spellCheck={false}
                    disabled={!canEdit || isPending}
                    value={draft[p] ?? ''}
                    onChange={(e) => setDraft((d) => ({ ...d, [p]: e.target.value }))}
                    placeholder="Not set"
                    className={cn(TAP_MD, 'w-full text-right border border-gray-300 rounded px-2 py-1 text-base md:text-sm focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 disabled:bg-gray-50 disabled:text-gray-400')}
                  />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {canEdit && (
        <div className="mt-3 flex items-center gap-3">
          <button
            type="button"
            onClick={handleSave}
            disabled={isPending}
            className={cn(TAP_MD, 'bg-blue-600 text-white text-sm font-medium px-4 py-2 rounded-md hover:bg-blue-700 disabled:opacity-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500')}
          >
            {isPending ? 'Saving…' : 'Save rates'}
          </button>
          {savedMsg && <span role="status" aria-live="polite" className="text-sm text-green-600">{savedMsg}</span>}
          {error && <span role="alert" className="text-sm text-red-600">{error}</span>}
        </div>
      )}
    </section>
  )
}
