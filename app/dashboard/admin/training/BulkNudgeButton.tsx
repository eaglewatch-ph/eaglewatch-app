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

import { useEffect, useRef, useState } from 'react'
import { Bell, Check } from 'lucide-react'
import { toast } from 'sonner'
import type { BulkNudgeResult } from './dashboard/nudge-actions'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { actionFailureText, maybeDoneText } from '@/lib/ui/failure-text'
import { isNextRedirect } from '@/lib/offline/queue-handlers'

export default function BulkNudgeButton({
  guardCount, run, label, title, scopeKey, disabled,
}: {
  guardCount: number
  /** Nothing can be sent while set; Cancel still works. */
  disabled?: boolean
  /** Names who is picked (module / track / guards). A change drops a confirm or a finished result. */
  scopeKey?: string
  run: () => Promise<{ ok: true; data: BulkNudgeResult } | { ok: false; error: string }>
  /** Idle-state label. Defaults to the Onboarding wording. */
  label?: string
  /** Tooltip explaining what the count covers. */
  title?: string
}) {
  const [phase, setPhase] = useState<'idle' | 'confirm' | 'sending' | 'done' | 'error'>('idle')
  const [message, setMessage] = useState<string | null>(null)
  const [seenScope, setSeenScope] = useState(scopeKey)
  // The pick changed while a nudge was being sent: its result still shows, with the button for the new pick beside it.
  const [movedMidSend, setMovedMidSend] = useState(false)
  // Set in the effect body, not only at init: StrictMode mounts, unmounts and mounts again.
  const mounted = useRef(false)
  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])

  const reset = () => { setPhase('idle'); setMessage(null); setMovedMidSend(false) }

  if (seenScope !== scopeKey) {
    setSeenScope(scopeKey)
    if (phase === 'sending') setMovedMidSend(true)
    else reset()
  }

  // The parents drop this button when the filter is cleared or the count reaches 0: a send still in flight then reports as a toast.
  const report = (outcome: 'done' | 'error', text: string) => {
    if (!mounted.current) {
      if (outcome === 'done') toast.success(text)
      else toast.error(text)
      return
    }
    setPhase(outcome)
    setMessage(text)
  }

  const go = async () => {
    setPhase('sending')
    setMovedMidSend(false)
    let r: Awaited<ReturnType<typeof run>>
    try {
      r = await run()
    } catch (e) {
      if (isNextRedirect(e)) return
      addBreadcrumbLazy('action.rejected', 'training:bulk-nudge')
      report('error', actionFailureText(e, maybeDoneText('Nudge', 'sent')))
      return
    }
    if (!r.ok) {
      report('error', r.error)
      return
    }
    // Report what actually happened, including partial failures — "Nudged" with
    // a silent skip count would overstate the result.
    const { guards, detachments, skipped } = r.data
    report(
      'done',
      `Nudged ${detachments} ${detachments === 1 ? 'detachment' : 'detachments'} for ${guards} ${guards === 1 ? 'guard' : 'guards'}`
      + (skipped > 0 ? ` · ${skipped} skipped` : ''),
    )
  }

  const result = phase === 'done' || phase === 'error' ? (
    <span
      className={cn('inline-flex flex-wrap items-center gap-1 text-xs font-medium', phase === 'done' ? 'text-success-fg' : 'text-danger-fg')}
      role="status"
    >
      {phase === 'done' && <Check className="h-3.5 w-3.5" aria-hidden="true" />}
      {message}
      {phase === 'error' && (
        <button type="button" onClick={reset} className={cn('underline', TAP_MD)}>
          Retry
        </button>
      )}
    </span>
  ) : null
  if (result && !movedMidSend) return result

  if (phase === 'confirm') {
    return (
      <span className="inline-flex flex-wrap items-center gap-2 text-xs">
        <span className="font-medium text-foreground">
          Nudge supervisors for {guardCount} {guardCount === 1 ? 'guard' : 'guards'}?
        </span>
        <Button type="button" size="sm" className={cn(TAP_MD, 'md:min-h-8')} disabled={disabled} onClick={go}>
          Confirm
        </Button>
        <Button type="button" size="sm" variant="ghost" className={cn(TAP_MD, 'md:min-h-8')} onClick={reset}>
          Cancel
        </Button>
      </span>
    )
  }

  const button = (
    <Button
      type="button"
      size="sm"
      variant="outline"
      disabled={disabled || phase === 'sending'}
      onClick={() => setPhase('confirm')}
      title={title ?? 'Send one notification per detachment covering every guard currently matching these filters'}
      className={cn(TAP_MD, 'h-auto whitespace-normal md:min-h-8')}
    >
      <Bell aria-hidden="true" />
      {phase === 'sending' ? 'Nudging…' : (label ?? `Nudge all ${guardCount}`)}
    </Button>
  )
  if (!result) return button
  return <span className="inline-flex flex-wrap items-center gap-2">{result}{button}</span>
}
