'use client'

import { useState, useTransition } from 'react'
import { toast } from 'sonner'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { BellRing } from 'lucide-react'
import { setRefresherDueSoonDays } from './actions'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'
import { UNSAVED_EDITS_TOAST_TEXT, noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import { actionFailureText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'

/** Owner control for the "due soon" reminder window. Sets how many days before a module's
 *  refresher due date it starts counting as due_soon — which drives BOTH the daily nudges
 *  (to the guard AND their supervisor) and the "due soon" badge/lenses, so they stay in sync.
 *  Mirrors the grace-days control on RetroEnforcementSettingsCard. */
export function RefresherReminderSettingsCard({ dueSoonDays }: { dueSoonDays: number }) {
  const safeRefresh = useSafeRefresh()
  const [days, setDays] = useState<number>(dueSoonDays)
  const [isSaving, startTransition] = useTransition()

  function save() {
    startTransition(async () => {
      let repaint = false
      try {
        const res = await setRefresherDueSoonDays(days)
        // The server answered. The action revalidates nothing: an ok is followed by the refresh below, a returned
        // error only owes one when an earlier rejected save left it owed.
        const refreshOwed = noteServerReached()
        if (res.ok) {
          toast.success(`Reminders now start ${days} day${days === 1 ? '' : 's'} before a refresher is due.`)
          await safeRefresh({ startTransition })
        } else {
          toast.error(res.error)
          repaint = refreshOwed
        }
      } catch (e) {
        addBreadcrumbLazy('action.rejected', 'training:refresher-days')
        toast.error(actionFailureText(e, 'Save failed — check your connection and try again. The setting may already be saved.'))
        if (!isSignedOutRejection(e)) repaint = true
      } finally {
        // Awaited inside the transition (`isSaving` locks the field and Save until the probe is decided); the typed days stay on screen.
        if (repaint) await safeRefresh({ message: UNSAVED_EDITS_TOAST_TEXT, startTransition })
      }
    })
  }

  return (
    <section className="rounded-xl border bg-white p-4 space-y-3">
      <div className="flex items-center gap-2">
        <BellRing className="h-4 w-4 text-slate-500" aria-hidden />
        <h2 className="text-sm font-semibold text-slate-800">Refresher reminder window</h2>
      </div>
      <p className="text-xs text-slate-500">
        How many days before a training module&apos;s re-certification is due it starts showing as
        <span className="font-medium text-slate-700"> due soon</span>. This one window drives the daily
        reminders — to the guard <span className="text-slate-400">and</span> their supervisor — as well as
        the &ldquo;due soon&rdquo; badges and admin lenses, so they always agree. An overdue refresher always
        reminds regardless of this window.
      </p>

      <div className="flex items-end gap-2">
        <label className="text-xs text-slate-700">
          Remind this many days ahead
          <input
            type="number"
            min={1}
            max={365}
            value={days}
            disabled={isSaving}
            onChange={(e) => setDays(Math.max(1, Math.min(365, Number.parseInt(e.target.value || '1', 10))))}
            className={cn('mt-1 block w-24 rounded-md border px-2 py-1.5 text-base md:text-sm', TAP_MD)}
          />
        </label>
        <button
          type="button"
          disabled={isSaving || days === dueSoonDays}
          onClick={save}
          className={cn('min-h-[40px] rounded-md border px-3 text-sm font-medium text-slate-700 hover:bg-slate-100 disabled:opacity-50', TAP_MD, 'md:min-h-[40px]')}
        >
          {isSaving ? 'Saving…' : 'Save'}
        </button>
      </div>
    </section>
  )
}
