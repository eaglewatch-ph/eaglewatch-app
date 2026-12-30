'use client'

import { useEffect, useRef, useState, useTransition, type ReactNode } from 'react'
import { MovementSwatch } from '@/lib/movement-swatch'
import { MOVEMENT_LABEL } from '@/lib/movements/labels'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import DuplicateMovementWarning from '@/lib/movements/DuplicateMovementWarning'
import { useChangeGuard } from './change-guard-context'
import { useGuardHeader } from './guard-header-context'
import { useQuickFileToggle } from './quick-file-toggle-context'
import GuardThumbnail from '@/components/admin/queue-page/GuardThumbnail'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'

// Modal scaffold shared by every per-type form. The form passes its tab
// definitions and footer; the shell handles backdrop, Esc-to-close, header,
// and tab switching.

export type FormTab = {
  key: string
  label: string
  // optional badge (e.g. " (3) ")
  badge?: string | number
  body: ReactNode
}

export default function FormShell({
  movementType,
  guardName,
  guardSubtitle,
  tabs,
  primaryLabel = 'Submit Guard Movement',
  pending,
  errorMessage,
  errorAction,
  onClose,
  onSubmit,
  onSecondarySubmit,
  secondaryLabel,
  audienceFootnote,
  canSubmit = true,
  availableTypes,
  onTypeChange,
  duplicateCheck,
  inline = false,
  banner,
}: {
  movementType: string
  guardName: string
  guardSubtitle?: string
  tabs: FormTab[]
  primaryLabel?: string
  pending: boolean
  errorMessage?: string | null
  /** Rendered right after the error text (e.g. an "Open it" link to the record the refusal names). */
  errorAction?: ReactNode
  onClose: () => void
  onSubmit: () => void
  // Optional second action (e.g. "Save & Print" alongside "Save"). When
  // both are provided the footer renders Cancel | Primary | Secondary.
  onSecondarySubmit?: () => void
  secondaryLabel?: string
  audienceFootnote?: string
  canSubmit?: boolean
  // When provided, render a movement-type switcher at the top of the form
  // body so the user can pivot to a different type without canceling.
  availableTypes?: { value: string; label: string }[]
  onTypeChange?: (newType: string) => void
  // When provided, FormShell renders a duplicate-movement warning bar above
  // the footer so supervisors see the conflict before submitting.
  duplicateCheck?: {
    guardId: string | null | undefined
    effectiveDate: string | null | undefined
    detachmentId: string | null | undefined
  }
  // When true, render the form inline (no fixed/modal overlay) so it can
  // sit inside the existing AdminEditPanel card. Esc-to-close still works
  // — the typed form's `onClose` is wired by the parent (often a no-op for
  // inline edit since cancel just discards local state).
  inline?: boolean
  // Optional notice rendered at the very top of the modal body (e.g. the
  // restored-draft banner). Kept as a slot so every typed form can show it
  // inside the scrolling body rather than as a sibling outside the overlay.
  banner?: ReactNode
}) {
  const [activeKey, setActiveKey] = useState(tabs[0]?.key ?? '')
  const panelRef = useRef<HTMLDivElement>(null)
  // Present only in the admin "+ New Movement" flow (NewMovementModal provides
  // it). Lets the user re-pick the guard from the form header instead of
  // cancelling and reopening. Absent in the supervisor portal → no button.
  const changeGuard = useChangeGuard()
  // Guard avatar — provided by the admin "+ New Movement" flow; null in the
  // supervisor portal (name-only, unchanged).
  const guardHeader = useGuardHeader()
  // Movement⇄Request tablist (+ the 201 lapsed-file callout riding the same
  // context) — provided only by the quick-file orchestrator (MovementPanel)
  // so both appear above a typed form the same way they already do on the
  // picker / generic / AO branches. Null everywhere else → no toggle, no
  // doc201 banner.
  const quickFileToggle = useQuickFileToggle()
  // Another account signed in under a kept quick-file panel: nothing may be sent (see QuickFileToggleValue.submitLocked).
  // Read through a ref as well, so a handler captured before the lock cannot fire after it.
  const submitLocked = !!quickFileToggle?.submitLocked
  const submitLockedRef = useRef(submitLocked)
  useEffect(() => { submitLockedRef.current = submitLocked })
  const guardedSubmit = (fn: () => void) => () => { if (submitLocked || submitLockedRef.current) return; fn() }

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

  const active = tabs.find((t) => t.key === activeKey) ?? tabs[0]

  return (
    // tap-ok: full-screen modal backdrop (`fixed inset-0 … bg-black/40`) whose only handler is click-outside-to-close — already far larger than 44px, the constant would do nothing
    <div
      className={inline ? '' : 'fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4'}
      onMouseDown={inline ? undefined : (e) => { if (e.target === e.currentTarget) onClose() }}
    >
      {/* tap-ok: this is the modal PANEL, not a control — its onMouseDown is a bare stopPropagation guarded by the `inline` ternary, which is what hides it from the guard's auto-skip of a bare stopPropagation form */}
      <div
        ref={panelRef}
        className={inline
          ? 'bg-white rounded-lg border border-gray-200 w-full overflow-hidden flex flex-col'
          : 'bg-white rounded-xl shadow-xl w-full max-w-xl mx-auto max-h-[92dvh] overflow-hidden flex flex-col'}
        onMouseDown={inline ? undefined : (e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="px-5 pt-5 pb-3 border-b border-gray-100 shrink-0">
          <div className="flex items-center gap-2 mb-1">
            <MovementSwatch value={movementType} size="md" />
            <span className="text-xs uppercase tracking-wide text-gray-500 font-medium">
              {MOVEMENT_LABEL[movementType] ?? movementType}
            </span>
          </div>
          <div className="flex items-start gap-2.5">
            {guardHeader && (
              <GuardThumbnail id={guardHeader.id} fullName={guardName} photoUrl={guardHeader.photoUrl} size={36} />
            )}
            <div className="min-w-0">
              <div className="flex items-center gap-2 flex-wrap">
                <h2 className="text-base font-semibold text-gray-900">{guardName}</h2>
                {changeGuard && (
                  <button
                    type="button"
                    onClick={changeGuard}
                    className={cn(TAP_MD, 'text-xs font-medium text-blue-600 hover:text-blue-700 hover:underline')}
                  >
                    Change
                  </button>
                )}
              </div>
              {guardSubtitle && (
                <p className="text-xs text-gray-400 mt-0.5">{guardSubtitle}</p>
              )}
            </div>
          </div>
        </div>

        {/* Tab strip — only render if more than one tab */}
        {tabs.length > 1 && (
          <div className="flex items-end gap-0 border-b border-gray-100 px-5 shrink-0 overflow-x-auto">
            {tabs.map((t) => (
              <button
                key={t.key}
                type="button"
                onClick={() => setActiveKey(t.key)}
                className={cn(
                  TAP_MD,
                  'px-3 py-2.5 text-sm font-medium whitespace-nowrap border-b-2 -mb-px',
                  active?.key === t.key
                    ? 'border-blue-600 text-blue-700'
                    : 'border-transparent text-gray-500 hover:text-gray-700',
                )}
              >
                {t.label}
                {t.badge !== undefined && t.badge !== '' && (
                  <span className="ml-1.5 text-xs text-gray-400">({t.badge})</span>
                )}
              </button>
            ))}
          </div>
        )}

        {/* Body */}
        <div
          className="px-5 py-4 overflow-y-auto flex-1 space-y-4"
          {...(quickFileToggle?.panelProps ?? {})}
        >
          {quickFileToggle?.node}
          {quickFileToggle?.doc201Banner}
          {banner}
          {availableTypes && onTypeChange && (
            <div>
              <label className="block text-xs font-medium text-gray-500 uppercase tracking-wide mb-1">Movement Type</label>
              <Select value={movementType} onValueChange={onTypeChange}>
                <SelectTrigger className={cn(TAP_MD, 'w-full')} disabled={quickFileToggle?.formSwitchLocked} aria-disabled={quickFileToggle?.formSwitchLocked || undefined}>
                  <SelectValue>
                    <span className="flex items-center gap-2">
                      <MovementSwatch value={movementType} size="md" />
                      {MOVEMENT_LABEL[movementType] ?? movementType}
                    </span>
                  </SelectValue>
                </SelectTrigger>
                <SelectContent>
                  {availableTypes.map((t) => (
                    <SelectItem key={t.value} value={t.value}>
                      <span className="flex items-center gap-2">
                        <MovementSwatch value={t.value} size="md" />
                        {t.label}
                      </span>
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          )}
          {active?.body}
          {duplicateCheck && (
            <DuplicateMovementWarning
              guardId={duplicateCheck.guardId}
              movementType={movementType}
              effectiveDate={duplicateCheck.effectiveDate}
              detachmentId={duplicateCheck.detachmentId}
            />
          )}
          {errorMessage && (
            <p className="mt-3 text-sm text-red-600">{errorMessage}{errorAction}</p>
          )}
        </div>

        {/* Footer */}
        <div className="px-5 py-4 border-t border-gray-100 flex flex-col sm:flex-row sm:items-center sm:justify-end gap-3 shrink-0">
          {audienceFootnote && (
            <p className="text-xs text-gray-400 sm:flex-1 leading-snug">
              {audienceFootnote}
            </p>
          )}
          <div className="flex items-stretch sm:items-center gap-2 sm:shrink-0">
            <button
              type="button"
              onClick={onClose}
              disabled={pending}
              className={cn(TAP_MD, 'px-4 py-1.5 rounded text-sm text-gray-600 hover:bg-gray-100 disabled:opacity-50')}
            >
              Cancel
            </button>
            <button
              type="button"
              onClick={guardedSubmit(onSubmit)}
              disabled={pending || !canSubmit || submitLocked}
              aria-disabled={submitLocked || undefined}
              className={cn(
                TAP_MD,
                'flex-1 sm:flex-none px-4 py-1.5 rounded text-sm font-medium disabled:opacity-50',
                onSecondarySubmit
                  ? 'text-blue-700 bg-white border border-blue-600 hover:bg-blue-50'
                  : 'text-white bg-blue-600 hover:bg-blue-700',
              )}
            >
              {pending ? 'Saving…' : primaryLabel}
            </button>
            {onSecondarySubmit && (
              <button
                type="button"
                onClick={guardedSubmit(onSecondarySubmit)}
                disabled={pending || !canSubmit || submitLocked}
                aria-disabled={submitLocked || undefined}
                className={cn(TAP_MD, 'flex-1 sm:flex-none px-4 py-1.5 rounded text-sm font-medium text-white bg-blue-600 hover:bg-blue-700 disabled:opacity-50')}
              >
                {pending ? 'Saving…' : (secondaryLabel ?? 'Save & Print')}
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  )
}

// Tiny helpers used inside form bodies — keep CSS class noise out of the
// individual form components.

export function FormField({
  label,
  required,
  hint,
  children,
}: {
  label: string
  required?: boolean
  hint?: ReactNode
  children: ReactNode
}) {
  return (
    <div className="space-y-1">
      <label className="block text-xs font-medium text-gray-500 uppercase tracking-wide">
        {label} {required && <span className="text-red-500">*</span>}
      </label>
      {children}
      {hint && <div className="text-xs text-gray-400">{hint}</div>}
    </div>
  )
}

export function FormGrid2({ children }: { children: ReactNode }) {
  return <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">{children}</div>
}

export function inputCls() {
  return 'w-full rounded border-gray-300 text-base md:text-sm'
}

export function useTransitionPending() {
  return useTransition()
}
