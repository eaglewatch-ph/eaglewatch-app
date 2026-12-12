'use client'

// components/quick-file/RequestPanel.tsx
//
// Renders the request form body once a guard is already selected.
// Reuses RequestFormOverlay + RequestFormControlsContext + the four request
// forms exactly as FileRequestShortcut / NewRequestButton do.
//
// The Movement⇄Request toggle is handed to RequestFormShell via
// QuickFileToggleContext (the same contract MovementPanel uses with the
// movement FormShell) so it renders INSIDE the card body — the two panels
// keep an identical header + toggle layout.

import { useEffect, useRef, useState } from 'react'
import {
  type RequestType,
  RequestFormOverlay,
  useConsecDoPolicy,
  TILES,
} from '@/components/guard-requests/RequestTypeTiles'
import { RequestFormControlsContext } from '@/components/guard-requests/request-form-controls-context'
import { QuickFileToggleContext } from '@/app/dashboard/admin/deployment/guard-movement/forms/shared/quick-file-toggle-context'
import RequestVacationLeaveForm from '@/components/guard-requests/forms/RequestVacationLeaveForm'
import RequestSwapDayOffForm from '@/components/guard-requests/forms/RequestSwapDayOffForm'
import RequestConsecutiveDayOffForm from '@/components/guard-requests/forms/RequestConsecutiveDayOffForm'
import RequestTransferForm from '@/components/guard-requests/forms/RequestTransferForm'
import { QUICK_FILE_PANEL_ID, QUICK_FILE_TAB_ID } from './QuickFileKindToggle'
import GuardThumbnail from '@/components/admin/queue-page/GuardThumbnail'
import type { ModalGuard } from '@/lib/movements/modal-guard'
import { TAP_ALWAYS } from '@/lib/ui/tap-target'

export default function RequestPanel({
  guard,
  userId,
  detachmentLabel,
  initialType,
  onChangeGuard,
  onClose,
  onSubmitted,
  toggle,
  banner,
  formSwitchLocked = false,
  submitLocked = false,
}: {
  guard: ModalGuard
  userId: string
  /** Cosmetic detachment name for the form sub-header; omit if unknown. */
  detachmentLabel?: string
  /** The request type the form opens on; defaults to vacation leave. */
  initialType?: RequestType
  /** Omit when guard is fixed (no change-guard control shown). */
  onChangeGuard?: () => void
  onClose: () => void
  onSubmitted: (r: { ok: boolean }) => void
  /** <QuickFileKindToggle/> rendered as the first child inside the overlay. */
  toggle: React.ReactNode
  /** The 201 lapsed-file callout (<Doc201FilingCallout/>), built once by
   *  QuickFileModal. Threaded the same way as `toggle`: passed directly to
   *  the no-detachment branch below, and via QuickFileToggleContext to the
   *  four request forms (RequestFormShell reads it from context, same as
   *  `toggle` — it isn't accepted as a prop by the individual forms). */
  banner?: React.ReactNode
  /** The panel is kept open through a confirmed sign-out: the request type selector is disabled and its setter ignores a
   *  switch (a different form would key its drafts on the old account's id). */
  formSwitchLocked?: boolean
  /** Another account is signed in on this phone: nothing may be sent from this panel (the shell disables its Submit and
   *  refuses a submit invoked anyway). Not set for a plain sign-out. */
  submitLocked?: boolean
}) {
  const [activeType, setActiveTypeState] = useState<RequestType>(initialType ?? 'vacation_leave')
  // Read through a ref: an open Select list or a stored callback must see the lock as it is NOW, not as it was when armed.
  const formSwitchLockedRef = useRef(formSwitchLocked)
  useEffect(() => { formSwitchLockedRef.current = formSwitchLocked })
  const setActiveType = (t: RequestType) => { if (!formSwitchLockedRef.current) setActiveTypeState(t) }
  // detachment_id is typed as string but may be '' when no detachment assigned.
  const hasDet = !!guard.detachment_id
  const allowsConsecDo = useConsecDoPolicy(guard.detachment_id, hasDet)

  const done = () => { onSubmitted({ ok: true }); onClose() }

  // Esc-to-close for the no-detachment branch only — the normal branch's
  // RequestFormShell brings its own Esc handler, so doubling up here would
  // fire the guarded close (and its discard confirm) twice per keypress.
  useEffect(() => {
    if (hasDet) return
    const handler = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      // A confirm dialog layered above (QuickFile's discard prompt) owns this Escape.
      if (e.defaultPrevented || document.querySelector('[role="dialog"][data-state="open"], [role="alertdialog"][data-state="open"]')) return
      onClose()
    }
    document.addEventListener('keydown', handler)
    return () => document.removeEventListener('keydown', handler)
  }, [hasDet, onClose])

  const common = {
    guardId: guard.id,
    guardName: guard.full_name,
    guardCode: guard.guard_code,
    detachmentId: guard.detachment_id,
    // Cosmetic detachment name; empty parts are dropped by the shell sub-header.
    detachmentLabel: detachmentLabel ?? '',
    onClose,
    onSuccess: done,
    userId,
  }

  const availableTypes = TILES.map((t) => ({
    value: t.type,
    label: t.label,
    disabled: t.type === 'consecutive_day_off' && allowsConsecDo === false,
  }))

  // Guard must have a detachment — all four forms require detachment_id.
  // Rendered in the same card shell as RequestFormShell (header block with
  // avatar + name, toggle inside the body) so the dead-end state doesn't
  // look like a different product from the working form.
  if (!hasDet) {
    return (
      <RequestFormOverlay onClose={onClose}>
        <div className="bg-white border border-slate-200 sm:rounded-xl shadow-sm overflow-hidden">
          <div className="px-4 pt-4 pb-3 border-b border-slate-200">
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs uppercase tracking-wide text-slate-500 font-medium">New Guard Request</span>
              <button
                onClick={onClose}
                className="shrink-0 inline-flex items-center justify-center text-slate-400 hover:text-slate-700 text-xl leading-none min-h-[44px] min-w-[44px] rounded-md hover:bg-slate-100"
                aria-label="Close"
              >
                ✕
              </button>
            </div>
            <div className="flex items-start gap-2.5">
              <GuardThumbnail id={guard.id} fullName={guard.full_name} size={36} />
              <div className="min-w-0">
                <h2 className="text-base font-semibold text-slate-900">{guard.full_name}</h2>
                {guard.guard_code && <p className="text-xs text-slate-400 mt-0.5">{guard.guard_code}</p>}
              </div>
            </div>
          </div>
          <div
            id={QUICK_FILE_PANEL_ID}
            role={toggle ? 'tabpanel' : undefined}
            aria-labelledby={toggle ? QUICK_FILE_TAB_ID.request : undefined}
            className="px-4 py-3 space-y-3"
          >
            {toggle}
            {banner}
            {/* A kind-locked modal (toggle null) has no Movement tab to send them to, and the viewer may lack the
                Deployment edit a movement needs, so point at someone who has it instead. */}
            <p className="text-sm text-red-600">
              {toggle
                ? 'This guard has no detachment assigned. File a movement first, then come back.'
                : 'This guard has no detachment assigned. Ask someone with Deployment access to assign one, then come back.'}
            </p>
            {onChangeGuard && (
              <button
                type="button"
                onClick={onChangeGuard}
                className={`text-sm text-blue-600 hover:underline ${TAP_ALWAYS}`}
              >
                ← Pick a different guard
              </button>
            )}
          </div>
        </div>
      </RequestFormOverlay>
    )
  }

  return (
    <RequestFormControlsContext.Provider
      value={{
        currentType: activeType,
        availableTypes,
        onChangeType: setActiveType,
        ...(onChangeGuard ? { onChangeGuard } : {}),
      }}
    >
      <QuickFileToggleContext.Provider
        value={{
          node: toggle,
          panelProps: {
            id: QUICK_FILE_PANEL_ID,
            ...(toggle ? { role: 'tabpanel' as const, 'aria-labelledby': QUICK_FILE_TAB_ID.request } : {}),
          },
          doc201Banner: banner,
          formSwitchLocked,
          submitLocked,
        }}
      >
        <RequestFormOverlay onClose={onClose}>
          {activeType === 'vacation_leave'      && <RequestVacationLeaveForm {...common} />}
          {activeType === 'swap_day_off'        && <RequestSwapDayOffForm {...common} />}
          {activeType === 'consecutive_day_off' && <RequestConsecutiveDayOffForm {...common} allowsConsecDo={allowsConsecDo ?? false} />}
          {activeType === 'transfer'            && <RequestTransferForm {...common} />}
        </RequestFormOverlay>
      </QuickFileToggleContext.Provider>
    </RequestFormControlsContext.Provider>
  )
}
