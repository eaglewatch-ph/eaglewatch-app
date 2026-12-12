'use client'
// components/dar/DarSubmitBar.tsx
//
// The supervisor's Submit DAR bar, rendered at the bottom of DARMobileCards.
// Sticky on phones (this is a field surface — the roster is long and the
// button must never be a scroll away).
//
// Presentational: the card state lives in DARMobileCards, so the actual
// submit does too. This component owns exactly one piece of state — whether
// the late-reason dialog is open — because that is a property of the button,
// not of the roster.

import { useState } from 'react'
import { LateReasonPrompt } from '@/components/dar/LateReasonPrompt'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'

type Props = {
  /** ISO timestamp of the most recent submission, or null if never submitted. */
  submittedAt: string | null
  submitting: boolean
  /** Server error, or a client pre-check failure. */
  error: string | null
  /** Non-null disables the button and is shown instead of the helper line. */
  disabledReason: string | null
  /** Minutes past the detachment's PHT deadline; <= 0 means on time. */
  minutesLate: number
  onSubmit: (lateReason: string | null) => void
}

/** PHT wall-clock for the "Submitted ✓ HH:MM" label. An explicit timeZone
 *  keeps SSR and the client agreeing (this renders inside the RSC payload). */
function phtTime(iso: string): string {
  try {
    return new Date(iso).toLocaleTimeString('en-PH', {
      timeZone: 'Asia/Manila', hour: '2-digit', minute: '2-digit', hour12: false,
    })
  } catch {
    return iso.slice(11, 16)
  }
}

export function DarSubmitBar({
  submittedAt, submitting, error, disabledReason, minutesLate, onSubmit,
}: Props) {
  const [latePromptOpen, setLatePromptOpen] = useState(false)
  const isLate = minutesLate > 0
  const disabled = submitting || disabledReason !== null

  const handleClick = () => {
    if (disabled) return
    if (isLate) { setLatePromptOpen(true); return }
    onSubmit(null)
  }

  return (
    <div className="sticky bottom-0 z-30 -mx-3 mt-2 border-t border-zinc-200 bg-white/95 px-3 py-2.5 backdrop-blur supports-[backdrop-filter]:bg-white/80">
      {error && (
        <div role="alert" className="mb-2 rounded bg-rose-50 px-2 py-1.5 text-xs text-rose-800">
          {error}
        </div>
      )}

      <button
        type="button"
        onClick={handleClick}
        disabled={disabled}
        aria-describedby="dar-submit-help"
        className={cn(
          TAP_MD,
          'w-full rounded-md px-4 py-2.5 text-sm font-semibold text-white transition-colors',
          submittedAt ? 'bg-zinc-600 hover:bg-zinc-700' : 'bg-emerald-600 hover:bg-emerald-700',
          'disabled:cursor-not-allowed disabled:opacity-50',
        )}
      >
        {submitting
          ? 'Submitting…'
          : submittedAt
            ? `Submitted ✓ ${phtTime(submittedAt)} — submit again`
            : isLate ? 'Submit DAR (late)' : 'Submit DAR'}
      </button>

      <p id="dar-submit-help" className="mt-1.5 text-center text-[11px] leading-4 text-zinc-500">
        {disabledReason
          ? disabledReason
          : submittedAt
            ? 'This DAR is signed. Further edits are recorded as amendments.'
            : isLate
              ? 'Past the deadline — you will be asked for a reason.'
              : 'Submitting signs the day and sends it to payroll timekeeping.'}
      </p>

      <LateReasonPrompt
        open={latePromptOpen}
        minutesLate={minutesLate}
        onCancel={() => setLatePromptOpen(false)}
        onConfirm={(reason) => { setLatePromptOpen(false); onSubmit(reason) }}
      />
    </div>
  )
}
