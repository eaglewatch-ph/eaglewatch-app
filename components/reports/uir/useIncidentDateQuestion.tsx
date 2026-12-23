'use client'
// The "is the date right?" step of the guard UIR forms (#395): a night-shift guard can date an after-midnight incident with
// the day the shift started. The host awaits ask() between "the guard pressed Submit" and the wording review / save, renders
// `step` and hides its form while `active`. INLINE and statically imported on purpose (no lazy dialog chunk): the question
// must work offline.
import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from 'react'
import { Button } from '@/components/ui/button'
import { useGuardLang, type GuardLang } from '@/lib/guard-lang'
import { phtDateOf, phtLocalToIso } from '@/lib/datetime/pht'
import { formatPhtDateTime } from '@/lib/datetime/pht-datetime'
import { nextDayIncidentSuggestion } from '@/lib/uir/late-filing'
import { TAP_ALWAYS } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'

const HINT: Record<GuardLang, string> = {
  en: 'Incident after midnight? Use the new day’s date, not the date your shift started.',
  tl: 'Nangyari pagkalampas ng hatinggabi? Petsa ng bagong araw ang ilagay, hindi ang petsa ng simula ng duty mo.',
}

/** The line under the date field; the host points the field's aria-describedby at `id`. */
export function IncidentDateHint({ id }: { id: string }) {
  const lang = useGuardLang()
  return <p id={id} className="mt-1 text-xs text-muted-foreground">{HINT[lang]}</p>
}

/** `new`: compared with the Submit tap. `edit`: compared with when the report was first filed. */
export type IncidentDateVariant = 'new' | 'edit'

const TEXT = {
  en: {
    title: 'Is the date right?',
    body: {
      new: (typed: string) => `You typed ${typed}. That is about 24 hours before now.`,
      edit: (typed: string) => `You typed ${typed}. That is about 24 hours before you filed this report.`,
    },
    today: (corrected: string) => `It happened today: ${corrected}`,
    change: (corrected: string) => `Change to ${corrected}`,
    keep: (typed: string) => `Keep ${typed}`,
    back: 'Back to the form',
  },
  tl: {
    title: 'Tama ba ang petsa?',
    body: {
      new: (typed: string) => `${typed} ang nilagay mo. Mga 24 oras na ang nakalipas.`,
      edit: (typed: string) => `${typed} ang nilagay mo. Mga 24 oras ito bago mo ipinasa ang report.`,
    },
    today: (corrected: string) => `Ngayong araw nangyari: ${corrected}`,
    change: (corrected: string) => `Palitan ng ${corrected}`,
    keep: (typed: string) => `Tama ang ${typed}`,
    back: 'Bumalik sa form',
  },
}

type Question = { typed: string; corrected: string; onFilingDay: boolean }
type Answer = 'correct' | 'keep' | 'back'
export type IncidentDateOutcome = 'proceed' | 'cancelled' | 'busy'

const show = (local: string) => formatPhtDateTime(phtLocalToIso(local), 'medium')

function IncidentDateStep({ question, variant, onAnswer }: { question: Question; variant: IncidentDateVariant; onAnswer: (a: Answer) => void }) {
  const text = TEXT[useGuardLang()]
  const headingId = useId()
  const heading = useRef<HTMLHeadingElement>(null)
  useEffect(() => {
    const el = heading.current
    if (!el) return
    el.focus()
    // The guard pressed Submit at the bottom of a long form; bring the step into view.
    if (typeof el.scrollIntoView === 'function') el.scrollIntoView({ block: 'start' })
  }, [])
  const button = cn(TAP_ALWAYS, 'h-auto w-full whitespace-normal')
  // "today" only when the corrected date really is the filing day (a late-evening time filed after midnight is not).
  const correct = variant === 'new' && question.onFilingDay ? text.today : text.change

  return (
    <div role="group" aria-labelledby={headingId} className="space-y-3 rounded-xl border border-amber-300 bg-amber-50 p-4">
      <h2 id={headingId} ref={heading} tabIndex={-1} className="text-base font-semibold text-amber-900 outline-none">{text.title}</h2>
      <p className="text-sm text-amber-900">{text.body[variant](show(question.typed))}</p>
      <div className="flex flex-col gap-2">
        <Button type="button" onClick={() => onAnswer('correct')} className={button}>{correct(show(question.corrected))}</Button>
        <Button type="button" variant="outline" onClick={() => onAnswer('keep')} className={button}>{text.keep(show(question.typed))}</Button>
        <Button type="button" variant="ghost" onClick={() => onAnswer('back')} className={button}>{text.back}</Button>
      </div>
    </div>
  )
}

export function useIncidentDateQuestion(variant: IncidentDateVariant): {
  /** Resolves 'proceed' at once unless the typed date looks one day early. On "correct" it writes the new value into `fd`
   *  and calls `setDay`, so the save, the offline queue item and the form all carry it. 'cancelled' = back to the form:
   *  release the busy state and send nothing. 'busy' = a duplicate submit: touch nothing. Never rejects. */
  ask: (input: {
    fd: FormData
    /** The time field's value: blank means `fd` holds a made-up 00:00, so there is nothing to ask about. */
    timeTyped: string
    filedAtIso: string | null | undefined
    setDay: (day: string) => void
  }) => Promise<IncidentDateOutcome>
  step: ReactNode
  active: boolean
} {
  const [question, setQuestion] = useState<Question | null>(null)
  const settleRef = useRef<((a: Answer) => void) | null>(null)
  // The exact value the guard said is right: a retry after a failed save does not ask again, a changed value does.
  const keptRef = useRef<string | null>(null)

  // Unmounting settles as "back". Strict-mode safe: nothing is pending at the mount-time double run.
  useEffect(() => () => { settleRef.current?.('back') }, [])

  const ask = useCallback(async ({ fd, timeTyped, filedAtIso, setDay }: {
    fd: FormData; timeTyped: string; filedAtIso: string | null | undefined; setDay: (day: string) => void
  }): Promise<IncidentDateOutcome> => {
    if (settleRef.current) return 'busy'
    try {
      const typed = String(fd.get('incident_date') ?? '')
      if (!timeTyped || !filedAtIso || typed === keptRef.current) return 'proceed'
      const corrected = nextDayIncidentSuggestion(typed, filedAtIso)
      if (!corrected) return 'proceed'
      const answer = await new Promise<Answer>((resolve) => {
        settleRef.current = (a) => { settleRef.current = null; setQuestion(null); resolve(a) }
        setQuestion({ typed, corrected, onFilingDay: corrected.slice(0, 10) === phtDateOf(filedAtIso) })
      })
      if (answer === 'back') return 'cancelled'
      if (answer === 'keep') keptRef.current = typed
      else {
        fd.set('incident_date', corrected)
        setDay(corrected.slice(0, 10))
      }
      return 'proceed'
    } catch {
      return 'proceed'                             // the question must never block a report
    }
  }, [])

  const answer = useCallback((a: Answer) => { settleRef.current?.(a) }, [])
  const step = question ? <IncidentDateStep question={question} variant={variant} onAnswer={answer} /> : null

  return { ask, step, active: question !== null }
}
