'use client'

// The phone's own place in line: the number, how many are ahead, and the full-screen "go to Table" when called.

import { useEffect, useState } from 'react'
import { Button } from '@/components/ui/button'
import { chime, enableSound, isSoundOn } from '@/lib/applicants/chime'
import { fillCopy, formatLineNumber, type ApplyCopy } from '@/lib/applicants/copy'
import type { ApplyState } from '@/lib/applicants/types'
import { keepScreenAwake } from '@/lib/applicants/wake-lock'
import { TAP_ALWAYS } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'

export type InLineState = Extract<ApplyState, { kind: 'in_line' }>

/** The sentence for where the person is in line; null while the count ahead is not known yet. */
function lineText(state: InLineState, copy: ApplyCopy): string | null {
  switch (state.line) {
    case 'waiting':
      return state.ahead === null ? null : fillCopy(copy.waiting, { n: state.ahead })
    case 'called':
    case 'with_interviewer':
      return fillCopy(copy.called, { t: state.table ?? '' })
    case 'not_here':
      return copy.notHere
    case 'done':
    case 'left':
      return copy.done
  }
}

export function InLine({
  state, copy, offline, notRemembered, onSwitch,
}: {
  state: InLineState
  copy: ApplyCopy
  offline: boolean
  /** The page cannot hear about this number: no count ahead, no call, no sound. A missed or finished visit still says so. */
  notRemembered?: boolean
  onSwitch: () => void
}) {
  const [soundOn, setSoundOn] = useState(isSoundOn)
  const [asking, setAsking] = useState(false)
  const called = state.line === 'called' && !notRemembered
  const calledAt = called ? state.calledAt : null
  const finished = state.line === 'done' || state.line === 'left'
  // a missed or finished visit has no call to wait for: its own sentence stays
  const cookieNote = notRemembered && !finished && state.line !== 'not_here'
  const number = formatLineNumber(state.number)

  // each call has its own time: a second call for the same number sounds again
  useEffect(() => {
    if (calledAt) chime()
  }, [calledAt])

  useEffect(() => {
    if (!finished) return keepScreenAwake()
  }, [finished])

  // The same elements in every state, so a screen reader hears the live region change.
  return (
    <div
      className={
        called
          ? 'fixed inset-0 z-40 flex overflow-y-auto bg-primary px-6 pt-[max(1.5rem,env(safe-area-inset-top))] pb-[max(1.5rem,env(safe-area-inset-bottom))] text-primary-foreground'
          : 'rounded-lg border bg-card p-4'
      }
    >
      <div className="m-auto w-full max-w-md space-y-4 text-center">
        {called && offline && (
          <p role="status" className="rounded-md bg-warning-bg p-3 text-sm text-warning-fg">
            {copy.connectionLost}
          </p>
        )}
        <p className={cn('text-base', !called && 'text-muted-foreground')}>{copy.yourNumber}</p>
        <p className="text-8xl font-bold tabular-nums">{number}</p>
        <p
          aria-live="assertive"
          aria-atomic="true"
          className={cn(
            'break-words',
            called ? 'text-5xl font-bold' : cookieNote ? 'rounded-md bg-warning-bg p-3 text-sm text-warning-fg' : 'text-lg',
          )}
        >
          {cookieNote ? copy.notRemembered : lineText(state, copy)}
        </p>
        {!soundOn && !finished && !notRemembered && (
          <Button type="button" variant="secondary" onClick={() => setSoundOn(enableSound())} className={`w-full ${TAP_ALWAYS}`}>
            {copy.soundOn}
          </Button>
        )}
        {asking ? (
          <div className="space-y-2 rounded-md bg-warning-bg p-3 text-warning-fg">
            <p className="text-sm break-words">{fillCopy(copy.otherPersonInLine, { n: number })}</p>
            <Button type="button" onClick={onSwitch} className={`h-auto w-full py-2 whitespace-normal ${TAP_ALWAYS}`}>
              {copy.signUpOther}
            </Button>
            <Button type="button" variant="outline" onClick={() => setAsking(false)} className={`w-full text-foreground ${TAP_ALWAYS}`}>
              {copy.cancel}
            </Button>
          </div>
        ) : (
          <Button type="button" variant="link" onClick={() => setAsking(true)}
            className={cn('h-auto w-full break-words whitespace-normal', called ? 'text-primary-foreground' : 'text-link', TAP_ALWAYS)}>
            {fillCopy(copy.otherPerson, { name: state.firstName })}
          </Button>
        )}
      </div>
    </div>
  )
}
