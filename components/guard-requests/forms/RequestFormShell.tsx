'use client'

import { useEffect, useRef, type ReactNode } from 'react'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { MovementSwatch } from '@/lib/movement-swatch'
import GuardThumbnail from '@/components/admin/queue-page/GuardThumbnail'
import { useQuickFileToggle } from '@/app/dashboard/admin/deployment/guard-movement/forms/shared/quick-file-toggle-context'
import { useRequestFormControls } from '../request-form-controls-context'
import { cn } from '@/lib/utils'
import { TAP_MD, TAP_SM, TAP_ICON_ALWAYS } from '@/lib/ui/tap-target'

type Props = {
  title: string
  step: number              // 1..4 highlight
  totalSteps?: number
  /** Request-type key (vacation_leave / swap_day_off / consecutive_day_off /
   * transfer) — colors the header swatch via the shared status-pill map, so
   * the chip matches the pill the queue row will render. */
  requestType: string
  /** Guard identity for the header block (avatar + name + code) — mirrors the
   * movement FormShell header so the two quick-file panels read as one UI. */
  guardId: string
  guardName: string
  guardCode: string
  detachmentLabel: string
  onClose: () => void
  onSubmit: () => void
  pending: boolean
  error: string | null
  /** Label override for the primary submit button. Defaults to
   * 'Submit Request to Admin'. Forms pass 'Resubmit to Admin' (flagged
   * revise) or 'Save Changes' (pending edit). */
  submitLabel?: string
  children: {
    request:     ReactNode  // Section 1
    detachment:  ReactNode  // Section 2
    guard:       ReactNode  // Section 3
    recommend:   ReactNode  // Section 4
  }
}

export default function RequestFormShell(props: Props) {
  const submitLabel = props.submitLabel ?? 'Submit Request to Admin'
  // Present only in the admin "+ New Request" flow (NewRequestButton /
  // FileRequestShortcut provide it). Drives the in-form type switcher +
  // change-guard. Null in the supervisor portal → neither control renders.
  const controls = useRequestFormControls()
  // Movement⇄Request tablist (+ the 201 lapsed-file callout riding the same
  // context) — provided only by the quick-file orchestrator (RequestPanel),
  // same contract as the movement FormShell, so both sit INSIDE the card body
  // instead of floating above it. Null elsewhere.
  const quickFileToggle = useQuickFileToggle()
  // Another account signed in under a kept quick-file panel: nothing may be sent (see QuickFileToggleValue.submitLocked).
  // Read through a ref as well, so a handler captured before the lock cannot fire after it.
  const submitLocked = !!quickFileToggle?.submitLocked
  const submitLockedRef = useRef(submitLocked)
  useEffect(() => { submitLockedRef.current = submitLocked })

  // Esc-to-close, matching the movement FormShell. In the quick-file flow
  // `onClose` is the orchestrator's guarded close, so a dirty form still gets
  // the "discard your entries?" confirm before anything is thrown away.
  const { onClose } = props
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      // A confirm dialog layered above (QuickFile's discard prompt) owns this Escape.
      if (e.defaultPrevented || document.querySelector('[role="dialog"][data-state="open"], [role="alertdialog"][data-state="open"]')) return
      onClose()
    }
    document.addEventListener('keydown', handler)
    return () => document.removeEventListener('keydown', handler)
  }, [onClose])

  return (
    <div className="bg-white border border-slate-200 sm:rounded-xl shadow-sm overflow-hidden">
      {/* Header — mirrors the movement FormShell: swatch + type row, then
          avatar + guard name with the code · detachment subtitle. */}
      <div className="px-4 pt-4 pb-3 border-b border-slate-200">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 min-w-0">
            <MovementSwatch value={props.requestType} size="md" />
            <span className="text-xs uppercase tracking-wide text-slate-500 font-medium truncate">
              {props.title}
            </span>
          </div>
          {/* 44×44 tap target per Apple HIG — the bare ✕ glyph alone is
              too small to reliably hit on a phone. */}
          <button
            onClick={props.onClose}
            className={cn('shrink-0 inline-flex items-center justify-center text-slate-400 hover:text-slate-700 text-xl leading-none rounded-md hover:bg-slate-100', TAP_ICON_ALWAYS)}
            aria-label="Close"
          >
            ✕
          </button>
        </div>
        <div className="flex items-start gap-2.5">
          <GuardThumbnail id={props.guardId} fullName={props.guardName} size={36} />
          <div className="min-w-0">
            <div className="flex items-center gap-2 flex-wrap">
              <h2 className="text-base font-semibold text-slate-900">{props.guardName}</h2>
              {controls?.onChangeGuard && (
                <button
                  type="button"
                  onClick={controls.onChangeGuard}
                  className={cn('text-xs font-medium text-blue-600 hover:text-blue-700 hover:underline', TAP_MD)}
                >
                  Change
                </button>
              )}
            </div>
            <p className="text-xs text-slate-400 mt-0.5 truncate">
              {[props.guardCode, props.detachmentLabel].filter(Boolean).join(' · ')}
            </p>
          </div>
        </div>
      </div>

      <div className="px-4 py-3 space-y-5" {...(quickFileToggle?.panelProps ?? {})}>
        {quickFileToggle?.node}
        {quickFileToggle?.doc201Banner}
        {controls && (
          <div>
            <label className="block text-xs font-bold uppercase tracking-wide text-slate-700 mb-1.5">Request Type</label>
            <Select
              value={controls.currentType}
              onValueChange={(v) => controls.onChangeType(v as typeof controls.currentType)}
            >
              <SelectTrigger className={cn(TAP_MD, 'w-full')} disabled={quickFileToggle?.formSwitchLocked} aria-disabled={quickFileToggle?.formSwitchLocked || undefined}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {controls.availableTypes.map((t) => (
                  <SelectItem key={t.value} value={t.value} disabled={t.disabled}>
                    {t.label}{t.disabled ? ' (not allowed here)' : ''}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        )}
        <Section num={1} label="Request"            current={props.step}>{props.children.request}</Section>
        <Section num={2} label="Detachment Details" current={props.step}>{props.children.detachment}</Section>
        <Section num={3} label="Guard Details"      current={props.step}>{props.children.guard}</Section>
        <Section num={4} label="Supervisor Recommendation" current={props.step}>{props.children.recommend}</Section>

        {props.error && (
          <div className="rounded-md bg-rose-50 border border-rose-200 px-3 py-2 text-sm text-rose-700">
            {props.error}
          </div>
        )}

        {/* Stack on mobile (column-reverse so primary action sits below
            cancel — easier thumb reach on a phone). Revert to inline
            right-aligned on >=sm. Bigger tap targets on mobile. */}
        <div className="flex flex-col-reverse sm:flex-row sm:items-center sm:justify-end gap-2 pt-2 border-t border-slate-100">
          <button
            onClick={props.onClose}
            className={cn('px-3 py-2.5 sm:py-1.5 rounded-md text-sm font-medium text-slate-600 hover:bg-slate-100', TAP_SM)}
          >
            Cancel
          </button>
          <button
            onClick={() => { if (submitLocked || submitLockedRef.current) return; props.onSubmit() }}
            disabled={props.pending || submitLocked}
            aria-disabled={submitLocked || undefined}
            className={cn('px-4 py-2.5 sm:py-1.5 rounded-md text-sm font-semibold bg-blue-600 text-white hover:bg-blue-700 disabled:opacity-50', TAP_SM)}
          >
            {props.pending ? 'Submitting…' : submitLabel}
          </button>
        </div>
      </div>
    </div>
  )
}

function Section({ num, label, current, children }: { num: number; label: string; current: number; children: ReactNode }) {
  return (
    <section>
      <div className="flex items-center gap-2 mb-2">
        <span className={`inline-flex items-center justify-center w-6 h-6 rounded-full text-xs font-bold ${
          num <= current ? 'bg-blue-600 text-white' : 'bg-slate-200 text-slate-600'
        }`}>{num}</span>
        <span className="text-xs font-bold uppercase tracking-wide text-slate-700">{label}</span>
      </div>
      <div className="pl-8">{children}</div>
    </section>
  )
}
