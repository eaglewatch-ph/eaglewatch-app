'use client'

// Proposed mode: click a store pin and this card opens over the map. It is a plain in-page card (not a Leaflet Popup),
// so the SA picker, the label field and the busy state are ordinary React. Escape closes it and focus goes back to the
// pin that opened it (the page restores it; see TerritoryClient). The card never writes by itself: it hands the chosen
// target to `onMove` / `onRevert` and shows the fixed error text it is given.
//
// Picker (invariant 9): EmployeePicker is a debounced server search over the whole roster and returns a result, not a
// value for a small in-memory list. This editor already holds the list it needs (the active SAs the page loaded, a
// few dozen people), and a pick must resolve to a name instantly for the overlay, so it is a plain native <select>
// over that list, the same kind of control the page's Region / McDo group filters use.
import { useEffect, useId, useRef, useState } from 'react'
import type { ProposalRow } from '@/lib/sa-territories/proposals'
import type { ClassifiedStore } from '@/lib/sa-territories/types'
import { TAP_ALWAYS, TAP_SELECT_ALWAYS } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import NotInAppNote from './NotInAppNote'
import type { RowTarget } from './useProposalRows'

export const LABEL_MAX = 80

export interface PopupSa {
  employeeId: string
  name: string
}

export interface StoreReassignPopupProps {
  store: ClassifiedStore
  /** Who covers the store today (display name), or null for none. */
  currentName: string | null
  /** The proposal's row for this store, if it has one. */
  row: ProposalRow | null
  /** Display name of the row's target (SA name, or the label). */
  proposedName: string | null
  stale: boolean
  /** The row's target SA can no longer be picked (inactive / not an SA any more). */
  targetUnavailable?: boolean
  sas: readonly PopupSa[]
  busy: boolean
  error: string | null
  onMove: (target: RowTarget) => void
  onRevert: () => void
  onClose: () => void
  /** The viewer may open the employee-create form, so the "not in the app yet" hint links to it. */
  canCreateEmployee?: boolean
  /** The closest other stores and who covers each in the view shown. */
  nearest?: readonly { id: string; name: string; km: number; saText: string }[]
}

const BTN = cn(TAP_ALWAYS, 'rounded border px-3 text-sm')

export default function StoreReassignPopup({
  store,
  currentName,
  row,
  proposedName,
  stale,
  targetUnavailable = false,
  sas,
  busy,
  error,
  onMove,
  onRevert,
  onClose,
  canCreateEmployee = false,
  nearest = [],
}: StoreReassignPopupProps) {
  const [employeeId, setEmployeeId] = useState('')
  const [labelMode, setLabelMode] = useState(false)
  const [label, setLabel] = useState('')
  const headingId = useId()
  const cardRef = useRef<HTMLElement>(null)
  const closeRef = useRef(onClose)
  closeRef.current = onClose

  // Focus the first field on open (and again when the field swaps between the SA list and the label box); a store that
  // cannot be moved has no field, so the close button takes it.
  useEffect(() => {
    const card = cardRef.current
    ;(card?.querySelector<HTMLElement>('select, input[type=text]') ?? card?.querySelector<HTMLElement>('button'))?.focus()
  }, [labelMode])
  // Escape closes, like the sibling map popups. A key a control already handled (defaultPrevented) is left alone.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return
      closeRef.current()
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [])

  const trimmed = label.trim()
  const labelValid = trimmed.length >= 1 && trimmed.length <= LABEL_MAX
  const canMove = !busy && (labelMode ? labelValid : employeeId !== '')
  const currentId = store.assignee.kind === 'sa' ? store.assignee.employeeId : null
  const reviewBlocked = store.store.needsReview || store.assignee.kind === 'needs_review'

  const submit = () => {
    if (!canMove) return
    onMove(labelMode ? { label: trimmed } : { employeeId })
  }

  return (
    <section
      ref={cardRef}
      role="dialog"
      aria-labelledby={headingId}
      data-testid="store-reassign-popup"
      className="absolute inset-x-2 bottom-2 z-[1000] max-h-[70%] overflow-y-auto rounded border border-gray-300 bg-white p-3 text-sm shadow-lg md:inset-x-auto md:right-2 md:top-2 md:bottom-auto md:w-80"
    >
      <div className="flex items-start justify-between gap-2">
        <div>
          <h3 id={headingId} className="font-semibold text-gray-900">
            {store.store.name}
          </h3>
          {store.store.storeCode ? <p className="text-xs text-gray-600">Code {store.store.storeCode}</p> : null}
        </div>
        <button
          type="button"
          onClick={onClose}
          aria-label="Close"
          className={cn(TAP_ALWAYS, 'min-w-[44px] rounded text-lg leading-none text-gray-600 hover:bg-gray-100')}
        >
          ×
        </button>
      </div>

      <p className="mt-1 text-gray-800" data-testid="popup-current">
        Today: {currentName ?? (reviewBlocked ? 'Needs review' : 'No SA')}
      </p>
      {row ? (
        <p className="text-gray-800" data-testid="popup-proposed">
          Proposed: <span className="font-medium">{proposedName ?? 'Unknown SA'}</span>
          {row.proposedEmployeeId === null ? <span className="text-gray-600"> (not in the app yet)</span> : null}
        </p>
      ) : null}
      {row && row.proposedEmployeeId === null ? (
        <p className="mt-0.5" data-testid="popup-create-employee">
          <NotInAppNote canCreate={canCreateEmployee} />
        </p>
      ) : null}
      {row && targetUnavailable ? (
        <p className="mt-1 text-xs text-amber-800" data-testid="popup-unavailable">
          This SA is no longer available as a target. Pick another SA or revert.
        </p>
      ) : null}
      {row && stale ? (
        <p className="mt-1 text-xs text-amber-800" data-testid="popup-stale">
          Today&apos;s cover changed since this move was saved. Use Rebase in the proposal panel to accept the new starting point.
        </p>
      ) : null}

      {reviewBlocked ? (
        <>
          <p className="mt-2 text-gray-700" data-testid="popup-review">
            {store.store.needsReviewReason ?? 'This store needs review.'} Fix its assignments first; it cannot be moved in a proposal.
          </p>
          {/* A row saved before the store went to review must stay removable (clear_rows never checks the store). */}
          {row ? (
            <button
              type="button"
              onClick={onRevert}
              disabled={busy}
              className={cn(BTN, 'mt-2 border-gray-300 bg-white text-gray-800 hover:bg-gray-50 disabled:opacity-50')}
            >
              Revert to current
            </button>
          ) : null}
        </>
      ) : (
        <form
          className="mt-2 space-y-2"
          onSubmit={(e) => {
            e.preventDefault()
            submit()
          }}
        >
          {labelMode ? (
            <>
              <label className="flex flex-col text-xs text-gray-600">
                SA name (not in the app yet)
                <input
                  type="text"
                  value={label}
                  maxLength={LABEL_MAX}
                  onChange={(e) => setLabel(e.target.value)}
                  disabled={busy}
                  className={cn(TAP_SELECT_ALWAYS, 'rounded border border-gray-300 bg-white px-2 text-sm text-gray-900')}
                />
                <span className="mt-0.5">1 to {LABEL_MAX} characters. Shown as TBD until the person is in the app.</span>
              </label>
              <NotInAppNote canCreate={canCreateEmployee} />
            </>
          ) : (
            <label className="flex flex-col text-xs text-gray-600">
              Move to SA
              <select
                value={employeeId}
                onChange={(e) => setEmployeeId(e.target.value)}
                disabled={busy}
                className={cn(TAP_SELECT_ALWAYS, 'rounded border border-gray-300 bg-white px-2 text-sm text-gray-900')}
              >
                <option value="">Choose an SA…</option>
                {sas.map((s) => (
                  <option key={s.employeeId} value={s.employeeId} disabled={s.employeeId === currentId}>
                    {s.name}
                    {s.employeeId === currentId ? ' (current)' : ''}
                  </option>
                ))}
              </select>
            </label>
          )}
          <label className={cn(TAP_ALWAYS, 'flex items-center gap-2 text-sm text-gray-800')}>
            <input
              type="checkbox"
              checked={labelMode}
              onChange={(e) => setLabelMode(e.target.checked)}
              disabled={busy}
              className="h-5 w-5 md:h-4 md:w-4"
            />
            SA not in the app yet
          </label>
          <div className="flex flex-wrap gap-2">
            <button
              type="submit"
              disabled={!canMove}
              className={cn(BTN, 'border-blue-700 bg-blue-700 text-white disabled:cursor-not-allowed disabled:opacity-50')}
            >
              {busy ? 'Saving…' : 'Move store'}
            </button>
            {row ? (
              <button
                type="button"
                onClick={onRevert}
                disabled={busy}
                className={cn(BTN, 'border-gray-300 bg-white text-gray-800 hover:bg-gray-50 disabled:opacity-50')}
              >
                Revert to current
              </button>
            ) : null}
          </div>
        </form>
      )}
      {nearest.length > 0 ? (
        <div className="mt-2" data-testid="popup-nearest">
          <h4 className="text-xs font-semibold">Nearest stores</h4>
          <ul className="text-xs text-muted-foreground">
            {nearest.map((n) => (
              <li key={n.id}>
                {n.name} · {n.km.toFixed(1)} km · {n.saText}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      {error ? (
        <p role="alert" className="mt-2 text-sm text-red-700" data-testid="popup-error">
          {error}
        </p>
      ) : null}
    </section>
  )
}
