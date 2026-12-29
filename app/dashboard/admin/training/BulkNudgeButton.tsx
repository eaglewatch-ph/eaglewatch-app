'use client'
// app/dashboard/admin/training/BulkNudgeButton.tsx
//
// Shared "Nudge all N" control for the Training lenses. Extracted verbatim from
// TrainingModuleChips (Onboarding) so the Refreshers lens can mirror it rather
// than fork a second copy — the two must stay identical, because a supervisor
// who gets nudged from both lenses should see the same interaction shape.
//
// Two-step: the first click arms a Confirm, because this fans a notification
// out to every supervisor of every covered guard and there is no undo. Kept
// inline rather than as a modal — the host is a lightweight filter/header band,
// and a dialog for a two-word confirmation is heavier than the decision.
//
// Lives in its own component so its `useState` sits above no early return
// (the Onboarding parent bails out when there are no modules).

import { useState } from 'react'
import { Bell, Check } from 'lucide-react'
import type { BulkNudgeResult } from './dashboard/nudge-actions'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { actionFailureText, maybeDoneText } from '@/lib/ui/failure-text'
import { isNextRedirect } from '@/lib/offline/queue-handlers'

export default function BulkNudgeButton({
  guardCount, run, label, title,
}: {
  guardCount: number
  run: () => Promise<{ ok: true; data: BulkNudgeResult } | { ok: false; error: string }>
  /** Idle-state label. Defaults to the Onboarding wording. */
  label?: string
  /** Tooltip explaining what the count covers. */
  title?: string
}) {
  const [phase, setPhase] = useState<'idle' | 'confirm' | 'sending' | 'done' | 'error'>('idle')
  const [message, setMessage] = useState<string | null>(null)

  const go = async () => {
    setPhase('sending')
    let r: Awaited<ReturnType<typeof run>>
    try {
      r = await run()
    } catch (e) {
      if (isNextRedirect(e)) return
      addBreadcrumbLazy('action.rejected', 'training:bulk-nudge')
      setPhase('error')
      setMessage(actionFailureText(e, maybeDoneText('Nudge', 'sent')))
      return
    }
    if (!r.ok) {
      setPhase('error')
      setMessage(r.error)
      return
    }
    setPhase('done')
    // Report what actually happened, including partial failures — "Nudged" with
    // a silent skip count would overstate the result.
    const { guards, detachments, skipped } = r.data
    setMessage(
      `Nudged ${detachments} ${detachments === 1 ? 'detachment' : 'detachments'} for ${guards} ${guards === 1 ? 'guard' : 'guards'}`
      + (skipped > 0 ? ` · ${skipped} skipped` : ''),
    )
  }

  if (phase === 'done' || phase === 'error') {
    return (
      <span
        className={phase === 'done' ? 'inline-flex items-center gap-1 text-xs font-medium text-emerald-700' : 'inline-flex items-center gap-1 text-xs font-medium text-red-700'}
        role="status"
      >
        {phase === 'done' && <Check className="h-3.5 w-3.5" />}
        {message}
        {phase === 'error' && (
          <button type="button" onClick={() => { setPhase('idle'); setMessage(null) }} className={cn('underline', TAP_MD)}>
            Retry
          </button>
        )}
      </span>
    )
  }

  if (phase === 'confirm') {
    return (
      <span className="inline-flex items-center gap-2 text-xs">
        <span className="font-medium text-gray-700">
          Nudge supervisors for {guardCount} {guardCount === 1 ? 'guard' : 'guards'}?
        </span>
        <button
          type="button"
          onClick={go}
          className={cn('rounded-md bg-amber-600 px-2 py-1 font-medium text-white hover:bg-amber-700', TAP_MD)}
        >
          Confirm
        </button>
        <button type="button" onClick={() => setPhase('idle')} className={cn('text-gray-500 underline', TAP_MD)}>
          Cancel
        </button>
      </span>
    )
  }

  return (
    <button
      type="button"
      disabled={phase === 'sending'}
      onClick={() => setPhase('confirm')}
      title={title ?? 'Send one notification per detachment covering every guard currently matching these filters'}
      className={cn('inline-flex min-h-[32px] items-center gap-1.5 rounded-md border border-amber-300 bg-amber-50 px-2.5 py-1 text-xs font-medium text-amber-800 hover:bg-amber-100 disabled:opacity-60', TAP_MD, 'md:min-h-[32px]')}
    >
      <Bell className="h-3.5 w-3.5" />
      {phase === 'sending' ? 'Nudging…' : (label ?? `Nudge all ${guardCount}`)}
    </button>
  )
}
