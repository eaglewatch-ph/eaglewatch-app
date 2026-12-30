'use client'

import { useState, useTransition } from 'react'
import { toast } from 'sonner'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { Button } from '@/components/ui/button'
import { Panel } from '@/components/ui/panel'
import { StatusChip } from '@/components/ui/status-chip'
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
    <Panel title="Refresher reminder window">
    <div className="space-y-3">
      <p className="text-xs text-muted-foreground">
        How many days before a training module&apos;s re-certification is due it starts showing as{' '}
        <StatusChip tone="warning" icon="attention">Due soon</StatusChip>. This one window drives the daily
        reminders — to the guard and their supervisor — as well as the &ldquo;due soon&rdquo; badges and admin
        lenses, so they always agree. An overdue refresher always reminds regardless of this window.
      </p>

      <div className="flex flex-wrap items-end gap-2">
        <label className="text-xs font-medium">
          Remind this many days ahead
          <input
            type="number"
            min={1}
            max={365}
            value={days}
            disabled={isSaving}
            onChange={(e) => setDays(Math.max(1, Math.min(365, Number.parseInt(e.target.value || '1', 10))))}
            className={cn('mt-1 block w-24 rounded-md border border-input bg-background px-2 py-1.5 text-base font-normal md:text-sm', TAP_MD)}
          />
        </label>
        <Button type="button" variant="outline" disabled={isSaving || days === dueSoonDays} onClick={save} className={TAP_MD}>
          {isSaving ? 'Saving…' : 'Save'}
        </Button>
      </div>
    </div>
    </Panel>
  )
}
