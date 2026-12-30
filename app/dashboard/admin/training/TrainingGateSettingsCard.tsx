'use client'

import { useState, useTransition } from 'react'
import { toast } from 'sonner'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { Info } from 'lucide-react'
import { Panel } from '@/components/ui/panel'
import { SegmentedToggle } from '@/components/ui/segmented-toggle'
import { setTrainingGateMode } from './actions'
import { noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import { actionFailureText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'
import ConfirmActionDialog from '@/components/ConfirmActionDialog'

type Mode = 'off' | 'soft' | 'hard'

const MODES: { value: Mode; label: string; hint: string }[] = [
  { value: 'off', label: 'Off', hint: 'No nudges, no locks.' },
  { value: 'soft', label: 'Soft', hint: 'Land on training + persistent banner. Free navigation.' },
  { value: 'hard', label: 'Hard', hint: 'In-process guards locked to training until they finish.' },
]

export function TrainingGateSettingsCard({
  mode,
  inProcessIncomplete,
  deployedIncomplete,
  hasPublishedRequired,
}: {
  mode: Mode
  inProcessIncomplete: number
  deployedIncomplete: number
  hasPublishedRequired: boolean
}) {
  const safeRefresh = useSafeRefresh()
  const [current, setCurrent] = useState<Mode>(mode)
  const [pendingHard, setPendingHard] = useState(false)
  const [isSaving, startTransition] = useTransition()
  // A refresh after a rejected-but-landed write hands the card the server's mode; follow it
  // (adjust state when a prop changes — render-time, no effect) and close the confirm panel.
  const [seenMode, setSeenMode] = useState<Mode>(mode)
  if (mode !== seenMode) {
    setSeenMode(mode)
    setCurrent(mode)
    setPendingHard(false)
  }

  function apply(next: Mode) {
    startTransition(async () => {
      let repaint = false
      try {
        const res = await setTrainingGateMode(next)
        // The server answered. The action revalidates nothing: an ok is followed by the refresh below, a returned
        // error only owes one when an earlier rejected save left it owed.
        const refreshOwed = noteServerReached()
        if (res.ok) {
          setCurrent(next)
          toast.success(`Completion gate set to ${next}.`)
          await safeRefresh({ startTransition })
        } else {
          toast.error(res.error)
          repaint = refreshOwed
        }
      } catch (e) {
        addBreadcrumbLazy('action.rejected', 'training:gate-mode')
        toast.error(actionFailureText(e, 'Save failed — check your connection and try again. The setting may already be saved.'))
        if (!isSignedOutRejection(e)) repaint = true
      } finally {
        // Awaited inside the transition (`isSaving` locks the mode buttons until the probe is decided).
        if (repaint) await safeRefresh({ startTransition })
        // The confirm box stays up, locked, until here: closed inside the transition, it goes when the new values land.
        startTransition(() => setPendingHard(false))
      }
    })
  }

  function onSelect(next: Mode) {
    if (next === current) return
    if (next === 'hard') {
      setPendingHard(true) // require confirmation
      return
    }
    setPendingHard(false)
    apply(next)
  }

  return (
    <Panel title="Completion gate">
    <div className="space-y-3">
      <p className="text-xs text-muted-foreground">
        Controls whether guards who haven&apos;t finished the default &quot;New Guard Onboarding&quot;
        curriculum are nudged (soft) or blocked (hard). Duty surfaces — sound-off, DTR,
        settings, notifications — are never blocked.
      </p>

      {!hasPublishedRequired && (
        <div className="flex items-start gap-2 rounded-lg bg-warning-bg p-2.5 text-xs text-warning-fg">
          <Info className="mt-0.5 h-4 w-4 shrink-0" aria-hidden />
          <span>
            No required modules are published yet — the gate is inactive regardless of this
            setting.
          </span>
        </div>
      )}

      <fieldset disabled={isSaving} className="min-w-0 border-0 p-0">
        <SegmentedToggle label="Gate mode" options={MODES} value={current} onChange={onSelect} />
      </fieldset>
      <p className="text-xs text-muted-foreground">{MODES.find((m) => m.value === current)?.hint}</p>

      <div className="grid grid-cols-2 gap-3 text-sm">
        <div className="min-w-0 rounded-lg bg-muted p-3">
          <div className="text-2xl font-semibold">{inProcessIncomplete}</div>
          <div className="text-xs text-muted-foreground">in-process guards still incomplete</div>
        </div>
        <div className="min-w-0 rounded-lg bg-muted p-3">
          <div className="text-2xl font-semibold">{deployedIncomplete}</div>
          <div className="text-xs text-muted-foreground">deployed guards incomplete (soft nudge only)</div>
        </div>
      </div>

      <ConfirmActionDialog
        open={pendingHard} onOpenChange={setPendingHard}
        title="Turn on the hard completion gate?"
        description={hasPublishedRequired ? <>
          This will lock {inProcessIncomplete} in-process guard{inProcessIncomplete === 1 ? '' : 's'}{' '}
          out of everything except sound-off, DTR, settings, and notifications until they finish.
          Deployed guards are not locked.
        </> : <>
          Nobody will be locked until a required module is published. The hard setting is saved now and takes
          effect then.
        </>}
        confirmLabel="Turn on hard gate" confirmVariant="destructive" pending={isSaving} pendingLabel="Applying…"
        onConfirm={() => apply('hard')}
      />
    </div>
    </Panel>
  )
}
