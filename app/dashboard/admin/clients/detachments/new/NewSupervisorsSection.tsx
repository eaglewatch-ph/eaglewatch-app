'use client'

// The Supervisors tab on "Add Detachment": the saved tab's table over a light picker list, plus the "at least one person"
// rule as native validity on a proxy input, which is mounted whether or not the list has loaded.
import { useEffect, useRef, useState } from 'react'
import { Skeleton } from '@/components/ui/skeleton'
import { useTabActive } from '@/components/master-lists/TabActive'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'
import { whenStreamSettled } from '@/lib/ui/stream-settled'
import { actionFailureText, loadFailedText } from '@/lib/ui/failure-text'
import SupervisorsTable from '../[id]/supervisors-tab/SupervisorsTable'
import { loadNewDetachmentSupervisors } from '../[id]/supervisors-tab/load-actions'
import type { NewDetachmentSupervisors } from '../[id]/supervisors-tab/data'
import { rosterProblem, type RosterRow } from './initial-setup'

export default function NewSupervisorsSection({ required }: {
  /** False for a store created as Terminated. */
  required: boolean
}) {
  const active = useTabActive()
  const [data, setData] = useState<NewDetachmentSupervisors | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [attempt, setAttempt] = useState(0)
  const asked = useRef<number | null>(null)
  const [rows, setRows] = useState<RosterRow[]>([])
  const [refused, setRefused] = useState(false)
  const box = useRef<HTMLDivElement>(null)
  const proxy = useRef<HTMLInputElement>(null)
  const problem = rosterProblem(rows, required)

  useEffect(() => { proxy.current?.setCustomValidity(problem ?? '') }, [problem])

  useEffect(() => {
    if (!active || data || asked.current === attempt) return
    asked.current = attempt
    setError(null)
    whenStreamSettled()
      .then(() => loadNewDetachmentSupervisors())
      .then(setData)
      .catch((e: unknown) => setError(actionFailureText(e, loadFailedText('the people list'))))
  }, [active, attempt, data])

  return (
    <div ref={box} tabIndex={-1} className="relative min-w-0 space-y-2">
      <p className="text-sm text-muted-foreground">
        {required
          ? 'Required to save: at least one person, each with a position. A Security Assistant alone is enough.'
          : 'Not required for a terminated detachment.'}
      </p>
      {refused && problem && <p className="text-sm text-danger-fg">{problem}</p>}
      {data ? (
        <SupervisorsTable options={data.supervisors} defaultAssigned={[]} today={data.today}
          requirePosition={required} onRowsChange={setRows} />
      ) : error ? (
        <div role="alert" className="rounded-xl border bg-danger-bg p-4 text-sm text-danger-fg">
          <p>{error}</p>
          <button type="button" onClick={() => setAttempt((a) => a + 1)}
            className={cn(TAP_MD, 'mt-2 rounded border bg-card px-3 py-1.5 text-sm font-medium')}>
            Try again
          </button>
        </div>
      ) : (
        <Skeleton className="h-64 rounded-xl" />
      )}
      {/* Not readOnly: constraint validation skips readOnly inputs. */}
      {/* tap-ok: a 1px invisible, aria-hidden, tabIndex -1 validation proxy, never touched */}
      <input ref={proxy} type="text" data-testid="supervisors-required" defaultValue="" tabIndex={-1} aria-hidden="true"
        onInvalid={() => setRefused(true)} onFocus={() => box.current?.focus()}
        className="absolute bottom-0 left-0 h-px w-px opacity-0 pointer-events-none text-base" />
    </div>
  )
}
