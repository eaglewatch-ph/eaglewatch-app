'use client'

// What every press on the timesheet shares: paint from the action's own answer, then one safe refresh; busy on the row that was pressed;
// a fixed sentence for a call that did not come back; one batch id per press. Also the few form pieces the settle screens share.
import { useRef, useState } from 'react'
import { isSignedOutRejection } from '@/lib/auth/signed-out'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { REASON_LABELS } from '@/lib/timesheet/config'
import type { ReasonCode } from '@/lib/timesheet/types'
import type { StoreView } from '@/lib/timesheet/view'
import { actionFailureText, maybeDoneText } from '@/lib/ui/failure-text'
import { noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import { TAP_SELECT_ALWAYS } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'

/** The store as the action answered it. null: the write stands, or may stand, and the store has to be read again. */
export type Paint = (store: StoreView | null) => void

type Answer<T> = { ok: true; data: T } | { error: string; message?: string }

export function usePress(paint: Paint) {
  const safeRefresh = useSafeRefresh()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const running = useRef(false)
  const last = useRef<{ key: string; id: string } | null>(null)

  /** The same press again, after a call that did not come back, keeps its id: the database then answers with its first answer. */
  const batchFor = (intent: unknown): string => {
    const key = JSON.stringify(intent)
    if (last.current?.key !== key) last.current = { key, id: crypto.randomUUID() }
    return last.current.id
  }

  async function run<T>(label: string, action: () => Promise<Answer<T>>, done?: (data: T) => void): Promise<void> {
    if (running.current) return
    running.current = true
    setBusy(true)
    setError(null)
    try {
      const result = await action()
      const owed = noteServerReached()
      last.current = null
      if ('error' in result) {
        // The rate limiter's `error` is a code; its sentence is `message`.
        setError(result.message ?? result.error)
        if (owed) void safeRefresh()
        return
      }
      paint((result.data as { store?: StoreView | null } | null)?.store ?? null)
      done?.(result.data)
      void safeRefresh()
    } catch (e) {
      addBreadcrumbLazy('action.rejected', `timesheet:${label}`)
      setError(actionFailureText(e, maybeDoneText('Save', 'saved')))
      if (!isSignedOutRejection(e)) {
        paint(null)
        void safeRefresh()
      }
    } finally {
      running.current = false
      setBusy(false)
    }
  }

  return { busy, error, run, batchFor }
}

export function PressError({ error }: { error: string | null }) {
  return error ? <p role="alert" className="break-words text-sm text-danger-fg">{error}</p> : null
}

export function Select({ label, value, options, onChange, empty = 'Pick one' }: {
  label: string
  value: string
  options: readonly (readonly [string, string])[]
  onChange: (value: string) => void
  empty?: string
}) {
  return (
    <label className="block space-y-1">
      <span className="block text-sm font-medium">{label}</span>
      <select
        className={cn(TAP_SELECT_ALWAYS, 'w-full min-w-0 rounded-md border bg-card px-2 text-base md:text-sm')}
        value={value}
        onChange={(e) => onChange(e.target.value)}
      >
        <option value="">{empty}</option>
        {options.map(([v, text]) => <option key={v} value={v}>{text}</option>)}
      </select>
    </label>
  )
}

const REASONS = Object.entries(REASON_LABELS) as [ReasonCode, string][]

export const ReasonSelect = ({ value, onChange }: { value: string; onChange: (v: string) => void }) => (
  <Select label="Reason" value={value} options={REASONS} onChange={onChange} />
)

export const asReason = (v: string): ReasonCode | undefined => (v ? (v as ReasonCode) : undefined)
