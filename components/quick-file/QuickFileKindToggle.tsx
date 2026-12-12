'use client'
import type { QuickFileKind } from './types'
import { TAP_ALWAYS } from '@/lib/ui/tap-target'

// Stable ARIA ids. The quick-file modal is a singleton (one provider, one open
// modal at a time), so static ids are safe — and they let the active panel
// body declare role="tabpanel" + aria-labelledby without threading generated
// ids across components. The panel sets `id={QUICK_FILE_PANEL_ID}`; each tab
// labels it via aria-labelledby = QUICK_FILE_TAB_ID[kind].
export const QUICK_FILE_PANEL_ID = 'quickfile-active-panel'
export const QUICK_FILE_TAB_ID: Record<QuickFileKind, string> = {
  movement: 'quickfile-tab-movement',
  request: 'quickfile-tab-request',
}

export default function QuickFileKindToggle({
  kind, onChange, disableRequest, locked = false, controlsPanel = false,
}: {
  kind: QuickFileKind
  onChange: (k: QuickFileKind) => void
  disableRequest?: boolean
  /** A panel kept open through a confirmed sign-out: switching would mount a different form under the old id. */
  locked?: boolean
  /** True when rendered directly above a form panel — tabs then point at the
   *  tabpanel via aria-controls. Omitted in the pre-pick picker view, where no
   *  panel element exists yet (a dangling aria-controls would be invalid). */
  controlsPanel?: boolean
}) {
  return (
    <div className="flex rounded-lg bg-gray-100 p-0.5 mb-3" role="tablist" aria-label="File type">
      {(['movement', 'request'] as const).map((k) => {
        const on = kind === k
        const disabled = locked || (k === 'request' && disableRequest)
        return (
          <button
            key={k}
            type="button"
            role="tab"
            id={QUICK_FILE_TAB_ID[k]}
            aria-selected={on}
            aria-controls={controlsPanel && on ? QUICK_FILE_PANEL_ID : undefined}
            disabled={disabled}
            aria-disabled={disabled || undefined}
            onClick={() => !disabled && onChange(k)}
            className={`flex-1 text-sm font-semibold py-1.5 rounded-md transition ${TAP_ALWAYS} ${
              on ? 'bg-white text-gray-900 shadow-sm' : 'text-gray-500 hover:text-gray-700'
            } ${disabled ? 'opacity-40 cursor-not-allowed' : ''}`}
          >
            {k === 'movement' ? 'Movement' : 'Request'}
          </button>
        )
      })}
    </div>
  )
}
