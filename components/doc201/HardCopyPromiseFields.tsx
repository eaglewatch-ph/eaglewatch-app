'use client'

// The "hard copy" choice of the renewal-submit dialog (plan R9-1, owner rev 5): none / the guard will pass the original by <date> /
// (supervisors only) the original is collected and the supervisor hands it to HR by <date>. The date picker defaults to today + 7 and
// is bounded today..today + 30 (PHT). `today` is the server's PHT day, passed in as a prop -- never read from the clock here
// (invariant #5); the server re-validates.

import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import {
  defaultPromiseDate, promiseBounds, promiseDateMessage, promiseDateProblem, type HardCopyChoice,
} from '@/lib/doc201/promise-dates'

export type HardCopyAudience = 'supervisor' | 'guard' | 'hr'

/** A supervisor HR may name as the one who collected the original (assigned, or covering today). */
export type SupervisorChoice = { userId: string; label: string }

type Option = { kind: HardCopyChoice['kind']; label: string }

const OPTIONS: Record<HardCopyAudience, Option[]> = {
  supervisor: [
    { kind: 'none', label: 'No hard copy to follow' },
    { kind: 'guard_will_pass', label: 'Guard will pass the original by' },
    { kind: 'collected', label: "Original collected — I'll hand it to HR by" },
  ],
  guard: [
    { kind: 'none', label: 'No hard copy to follow' },
    { kind: 'guard_will_pass', label: "I'll bring the original by" },
  ],
  hr: [
    { kind: 'none', label: 'No hard copy to follow' },
    { kind: 'guard_will_pass', label: 'Guard will pass the original by' },
    { kind: 'collected', label: 'Original collected by a supervisor, who hands it to HR by' },
  ],
}

export function HardCopyPromiseFields({
  audience, today, value, onChange, disabled = false, idPrefix = 'hard-copy', supervisors,
}: {
  audience: HardCopyAudience
  /** Server PHT day key. */
  today: string
  value: HardCopyChoice
  onChange: (next: HardCopyChoice) => void
  disabled?: boolean
  idPrefix?: string
  /** HR audience: who the original may be "collected by". */
  supervisors?: SupervisorChoice[]
}) {
  const bounds = promiseBounds(today)
  const problem = value.kind === 'none' ? null : promiseDateProblem(value.promisedBy, today)

  function pick(kind: HardCopyChoice['kind']) {
    if (kind === 'none') { onChange({ kind: 'none' }); return }
    // Keep a date the submitter already typed when they switch between the two dated options.
    const keep = value.kind !== 'none' ? value.promisedBy : defaultPromiseDate(today)
    if (kind === 'collected' && audience === 'hr') {
      const sup = value.kind === 'collected' ? value.supervisorUserId : undefined
      onChange({ kind, promisedBy: keep, ...(sup ? { supervisorUserId: sup } : {}) })
      return
    }
    onChange({ kind, promisedBy: keep })
  }

  return (
    <fieldset className="space-y-1.5" disabled={disabled}>
      <legend className="text-sm font-medium leading-none">Hard copy</legend>
      <div className="space-y-1">
        {OPTIONS[audience].map((o) => (
          <label key={o.kind} className="flex min-h-[44px] items-center gap-2 text-sm sm:min-h-0 cursor-pointer">
            <input
              type="radio" name={`${idPrefix}-choice`} className="h-4 w-4 shrink-0"
              checked={value.kind === o.kind} onChange={() => pick(o.kind)}
            />
            <span>{o.label}</span>
          </label>
        ))}
      </div>
      {audience === 'hr' && value.kind === 'collected' && (
        <div className="space-y-1">
          <Label htmlFor={`${idPrefix}-supervisor`} className="sr-only">Collected by</Label>
          <select
            id={`${idPrefix}-supervisor`} value={value.supervisorUserId ?? ''} required
            onChange={(e) => onChange({ kind: 'collected', promisedBy: value.promisedBy, ...(e.target.value ? { supervisorUserId: e.target.value } : {}) })}
            className="min-h-[44px] w-full rounded-md border border-gray-300 bg-white px-2 text-base sm:min-h-0 sm:text-sm"
          >
            <option value="">Pick the supervisor…</option>
            {(supervisors ?? []).map((s) => <option key={s.userId} value={s.userId}>{s.label}</option>)}
          </select>
          {(supervisors ?? []).length === 0 && <p className="text-xs text-amber-700">No supervisor is assigned to or covering this guard's detachment today.</p>}
        </div>
      )}
      {value.kind !== 'none' && (
        <div className="space-y-1">
          <Label htmlFor={`${idPrefix}-date`} className="sr-only">Hand-in date</Label>
          <Input
            id={`${idPrefix}-date`} type="date" required
            min={bounds.min} max={bounds.max} value={value.promisedBy}
            onChange={(e) => onChange({ kind: value.kind, promisedBy: e.target.value } as HardCopyChoice)}
            className="text-base sm:text-sm min-h-[44px] sm:min-h-0"
          />
          {problem
            ? <p className="text-xs text-red-600" role="alert">{promiseDateMessage(problem)}</p>
            : <p className="text-xs text-gray-500">Up to 30 days from today. Reminders go out as the date nears.</p>}
        </div>
      )}
    </fieldset>
  )
}
