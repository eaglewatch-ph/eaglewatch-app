// app/dashboard/admin/deployment/expiring-files/overview/BacklogTargetControl.tsx
// 'use client' — the owner's backlog-target editor, sitting in the header of
// the (server) ExpiredHistorySection.
//
// Small on purpose. The target is one number and one month; a full settings
// page for it would put the control three clicks away from the only screen it
// means anything on. So it is a chip that opens a two-field popover in place.
//
// Read-only viewers (no deployment edit right) still SEE the target — it is
// context for the numbers beside it, not a privilege — they just get a static
// chip instead of a button. With no target set and no right to set one, the
// control renders nothing rather than an inert affordance.
'use client'

import { useActionState, useEffect, useRef, useState, useTransition } from 'react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { useFocusTrap } from '@/lib/use-focus-trap'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import {
  DOC201_BACKLOG_TARGET_MAX, DOC201_TARGET_COPY,
  type Doc201BacklogTarget, type Doc201TargetKind,
} from '@/lib/doc201/backlog-target'
import { saveBacklogTarget, clearBacklogTarget } from './backlog-target-actions'

/** "Dec 2026" from "2026-12" — noon-UTC anchored, UTC-pinned (lint:tz idiom:
 *  a date-only value rendered in a client component must not depend on the
 *  runtime zone, or SSR and hydration disagree). */
function monthLabel(month: string): string {
  return new Date(`${month}-01T12:00:00Z`).toLocaleDateString('en-PH', {
    month: 'short', year: 'numeric', timeZone: 'UTC',
  })
}

export default function BacklogTargetControl({
  kind,
  target,
  canEdit,
  defaultMonth,
}: {
  /** Which target this chip edits. One component, two instances — the copy,
   *  the app_settings keys and the audit scope all follow the kind. */
  kind: Doc201TargetKind
  target: Doc201BacklogTarget | null
  canEdit: boolean
  /** Latest month in the series — seeds the month field when setting a first
   *  target, so the owner adjusts forward from "now" rather than from blank. */
  defaultMonth: string
}) {
  const copy = DOC201_TARGET_COPY[kind]
  const [open, setOpen] = useState(false)
  const [state, formAction, isSaving] = useActionState(saveBacklogTarget, {})
  const [isClearing, startClear] = useTransition()
  const panelRef = useRef<HTMLDivElement>(null)
  const wrapRef = useRef<HTMLDivElement>(null)
  const triggerRef = useRef<HTMLButtonElement>(null)

  useFocusTrap(open, panelRef)

  useEffect(() => {
    if (state?.ok) {
      toast.success(`${copy.label} saved.`)
      setOpen(false)
    }
    if (state?.error) toast.error(state.error)
  }, [state, copy.label])

  // Escape to dismiss + click-outside, matching the hand-rolled popovers
  // elsewhere in this section (the ⋯ menus on the ranked table).
  useEffect(() => {
    if (!open) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setOpen(false)
        triggerRef.current?.focus()
      }
    }
    const onDown = (e: MouseEvent) => {
      if (!wrapRef.current?.contains(e.target as Node)) setOpen(false)
    }
    document.addEventListener('keydown', onKey)
    document.addEventListener('mousedown', onDown)
    return () => {
      document.removeEventListener('keydown', onKey)
      document.removeEventListener('mousedown', onDown)
    }
  }, [open])

  if (!canEdit && !target) return null

  const chipText = target
    ? `${copy.label} ${target.value.toLocaleString('en-PH')} by ${monthLabel(target.month)}`
    : copy.empty

  if (!canEdit) {
    return (
      <span className="rounded-md border bg-muted px-2 py-1 text-xs text-muted-foreground whitespace-nowrap">
        {chipText}
      </span>
    )
  }

  const busy = isSaving || isClearing

  return (
    <div ref={wrapRef} className="relative">
      <button
        ref={triggerRef}
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        aria-haspopup="dialog"
        className={cn(TAP_MD, 'rounded-md border border-input px-2 py-1 text-xs font-medium text-foreground hover:bg-muted whitespace-nowrap')}
      >
        {chipText}
      </button>

      {open && (
        <div
          ref={panelRef}
          role="dialog"
          aria-modal="true"
          aria-label={copy.label}
          // Anchored LEFT, opening rightward into the content area. The
          // section header places this control on the left-hand side precisely
          // so that direction is always free — a right-anchored popover here
          // opens under the sidebar once the header wraps.
          className="absolute left-0 z-20 mt-1 w-72 max-w-[calc(100vw-3rem)] rounded-lg border bg-popover p-3 text-popover-foreground shadow-lg"
        >
          <p className="text-xs text-muted-foreground">{copy.blurb}</p>
          <form action={formAction} className="mt-3 space-y-3">
            <input type="hidden" name="target_kind" value={kind} />
            <div>
              <label htmlFor={`doc201-${kind}-target-value`} className="block text-xs font-medium text-foreground">
                {copy.label}
              </label>
              <input
                id={`doc201-${kind}-target-value`}
                name="target_value"
                type="number"
                inputMode="numeric"
                min={0}
                max={DOC201_BACKLOG_TARGET_MAX}
                step={1}
                required
                defaultValue={target?.value ?? ''}
                placeholder="e.g. 4000"
                className={cn(TAP_MD, 'mt-1 w-full rounded-md border border-input bg-background px-2 py-1.5 text-base md:text-sm tabular-nums')}
              />
            </div>
            <div>
              <label htmlFor={`doc201-${kind}-target-month`} className="block text-xs font-medium text-foreground">
                By month
              </label>
              <input
                id={`doc201-${kind}-target-month`}
                name="target_month"
                type="month"
                required
                defaultValue={target?.month ?? defaultMonth}
                className={cn(TAP_MD, 'mt-1 w-full rounded-md border border-input bg-background px-2 py-1.5 text-base md:text-sm')}
              />
            </div>
            <div className="flex items-center justify-between gap-2 pt-1">
              <Button type="submit" disabled={busy} className={cn(TAP_MD, 'px-3 py-1.5 text-xs')}>
                {isSaving ? 'Saving…' : 'Save target'}
              </Button>
              {target && (
                <Button
                  type="button"
                  variant="ghost"
                  disabled={busy}
                  onClick={() =>
                    startClear(async () => {
                      const res = await clearBacklogTarget(kind)
                      if (res.error) toast.error(res.error)
                      else {
                        toast.success(`${copy.label} cleared.`)
                        setOpen(false)
                      }
                    })
                  }
                  className={cn(TAP_MD, 'px-2 py-1.5 text-xs text-danger-fg hover:text-danger-fg')}
                >
                  {isClearing ? 'Clearing…' : 'Clear target'}
                </Button>
              )}
            </div>
          </form>
        </div>
      )}
    </div>
  )
}
