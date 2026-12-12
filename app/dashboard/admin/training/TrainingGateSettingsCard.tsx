'use client'

import { useState, useTransition } from 'react'
import { toast } from 'sonner'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { ShieldAlert, Info } from 'lucide-react'
import { setTrainingGateMode } from './actions'
import { noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import { actionFailureText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'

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
          setPendingHard(false)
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
    <section className="rounded-xl border bg-white p-4 space-y-3">
      <div className="flex items-center gap-2">
        <ShieldAlert className="h-4 w-4 text-slate-500" aria-hidden />
        <h2 className="text-sm font-semibold text-slate-800">Completion gate</h2>
      </div>
      <p className="text-xs text-slate-500">
        Controls whether guards who haven&apos;t finished the default "New Guard Onboarding"
        curriculum are nudged (soft) or blocked (hard). Duty surfaces — sound-off, DTR,
        settings, notifications — are never blocked.
      </p>

      {!hasPublishedRequired && (
        <div className="flex items-start gap-2 rounded-lg border border-amber-300 bg-amber-50 p-2.5 text-xs text-amber-900">
          <Info className="mt-0.5 h-4 w-4 shrink-0" aria-hidden />
          <span>
            No required modules are published yet — the gate is inactive regardless of this
            setting.
          </span>
        </div>
      )}

      <div role="group" aria-label="Gate mode" className="inline-flex rounded-lg border p-0.5">
        {MODES.map((m) => (
          <button
            key={m.value}
            type="button"
            disabled={isSaving}
            aria-pressed={current === m.value}
            onClick={() => onSelect(m.value)}
            className={`min-h-[44px] rounded-md px-4 text-sm font-medium transition ${
              current === m.value ? 'bg-indigo-600 text-white' : 'text-slate-600 hover:bg-slate-100'
            } disabled:opacity-50`}
          >
            {m.label}
          </button>
        ))}
      </div>
      <p className="text-xs text-slate-500">{MODES.find((m) => m.value === current)?.hint}</p>

      <div className="grid grid-cols-2 gap-3 text-sm">
        <div className="rounded-lg bg-slate-50 p-3">
          <div className="text-2xl font-semibold text-slate-800">{inProcessIncomplete}</div>
          <div className="text-xs text-slate-500">in-process guards still incomplete</div>
        </div>
        <div className="rounded-lg bg-slate-50 p-3">
          <div className="text-2xl font-semibold text-slate-800">{deployedIncomplete}</div>
          <div className="text-xs text-slate-500">deployed guards incomplete (soft nudge only)</div>
        </div>
      </div>

      {pendingHard && (
        <div className="rounded-lg border border-red-300 bg-red-50 p-3 text-sm text-red-900 space-y-2">
          <p className="font-medium">
            This will lock {inProcessIncomplete} in-process guard{inProcessIncomplete === 1 ? '' : 's'}{' '}
            out of everything except sound-off, DTR, settings, and notifications until they finish.
            Deployed guards are not locked.
          </p>
          <div className="flex gap-2">
            <button
              type="button"
              disabled={isSaving}
              onClick={() => apply('hard')}
              className="min-h-[44px] rounded-md bg-red-600 px-4 text-sm font-medium text-white hover:bg-red-700 disabled:opacity-50"
            >
              {isSaving ? 'Applying…' : 'Turn on hard gate'}
            </button>
            <button
              type="button"
              disabled={isSaving}
              onClick={() => setPendingHard(false)}
              className="min-h-[44px] rounded-md border px-4 text-sm font-medium text-slate-700 hover:bg-slate-100 disabled:opacity-50"
            >
              Cancel
            </button>
          </div>
        </div>
      )}
    </section>
  )
}
