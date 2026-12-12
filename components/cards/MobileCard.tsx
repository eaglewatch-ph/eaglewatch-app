// components/cards/MobileCard.tsx
//
// Shared mobile-row card shell. Used by the queue-page StatusSection and the
// generic ResponsiveTable primitive (components/cards/responsive-table).
// Two render modes:
//   - skeleton=true: gray pulsing placeholder (used during route transitions)
//   - skeleton=false: real card with primary/secondary/body/footer slots
// from the parent's `mobileFields` config.

'use client'

import type { ReactNode } from 'react'
import { TAP_MD } from '@/lib/ui/tap-target'

type Props = {
  skeleton?: boolean
  /** Optional thumbnail rendered to the left of primary content. */
  avatar?: ReactNode
  primary?: ReactNode
  secondary?: ReactNode
  body?: ReactNode
  footer?: ReactNode
  onClick?: () => void
  /**
   * Optional pre-rendered ReactNode shown below the card body when
   * `isExpanded` is true. Consumers in StatusSection pass the same node
   * they'd render in the desktop expanded-row panel.
   */
  expandedContent?: ReactNode
  /** True when this card's row is the currently expanded one. */
  isExpanded?: boolean
  /**
   * Called when the card is tapped to toggle expansion. When provided,
   * this takes precedence over `onClick` (matches StatusSection's
   * expandedContent-over-onRowClick precedence on desktop).
   */
  onToggleExpand?: () => void
  /**
   * Row identifier — used to give the expanded panel a stable id so the
   * parent StatusSection can `document.getElementById` and scroll it into
   * view on expansion. Optional; falls back to no id when omitted.
   */
  rowId?: string
  /** Optional Actions node (e.g. a `⋯` menu) rendered top-right of the card. */
  actions?: ReactNode
  /** When true, render the same focused-row treatment the desktop table uses
   *  (keyboard j/k navigation). */
  focused?: boolean
}

export default function MobileCard({
  skeleton, avatar, primary, secondary, body, footer, onClick,
  expandedContent, isExpanded, onToggleExpand, rowId, actions, focused,
}: Props) {
  if (skeleton) {
    return (
      <div className="rounded-lg border border-gray-200 bg-white p-2.5 animate-pulse">
        <div className="flex items-start gap-2">
          <div className="h-9 w-9 rounded-full bg-gray-200 flex-shrink-0" />
          <div className="flex-1 space-y-1.5">
            <div className="h-4 bg-gray-200 rounded w-2/3" />
            <div className="h-3 bg-gray-100 rounded w-1/2" />
            <div className="h-10 bg-gray-100 rounded" />
          </div>
        </div>
      </div>
    )
  }
  const inner = (
    <div className="flex items-start gap-2">
      {avatar && <div className="flex-shrink-0">{avatar}</div>}
      <div className="flex-1 min-w-0">
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0 text-sm font-medium text-gray-900">{primary}</div>
          <div className="flex items-start gap-1.5 flex-shrink-0">
            {secondary && <div className="text-xs text-gray-500">{secondary}</div>}
            {actions && <div className="-mt-0.5">{actions}</div>}
          </div>
        </div>
        {body && <div className="text-sm text-gray-700">{body}</div>}
        {footer && <div className="text-xs text-gray-500">{footer}</div>}
      </div>
    </div>
  )
  // Expansion mode takes precedence over plain onClick — they should not
  // both fire on the same tap.
  const handler = onToggleExpand ?? onClick
  const expandable = onToggleExpand != null
  const panelId = expandable && rowId ? `row-card-panel-${rowId}` : undefined
  // The interactive container is a div+role=button rather than a real
  // <button> so the card body can contain other buttons (e.g. the inline
  // status select that powers per-row state changes). Native nested
  // buttons throw a React hydration error and are invalid HTML.
  if (handler) {
    return (
      <div className="space-y-2">
        <div
          role="button"
          tabIndex={0}
          onClick={(e) => {
            // Don't fire the card expansion when the tap originated on an
            // interactive descendant (status select, action buttons, links).
            if ((e.target as HTMLElement).closest('button,a,select,input,textarea,label,[role="button"]') !== e.currentTarget) return
            handler()
          }}
          onKeyDown={(e) => {
            if (e.target !== e.currentTarget) return
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault()
              handler()
            }
          }}
          aria-expanded={expandable ? !!isExpanded : undefined}
          aria-controls={expandable && isExpanded ? panelId : undefined}
          data-row-focus={rowId}
          // TAP_MD, not TAP_ALWAYS: this card IS the phone layout — both
          // consumers pair it with a `hidden md:block` table at `md`
          // (StatusSection, ResponsiveTable) — so from `md` up the only thing
          // rendering it is a deliberate desktop card grid, which keeps the
          // height it has today. A card with a `primary` slot and nothing else
          // measured 42px in WebKit without this (`p-2.5` + one `text-sm` line
          // + the border); a card with a body and footer is already 74px and
          // does not move.
          className={`block w-full text-left rounded-lg border bg-white p-2.5 space-y-1 active:bg-gray-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 focus-visible:ring-offset-2 transition-colors cursor-pointer ${TAP_MD} ${
            focused ? 'border-blue-300 bg-blue-50 ring-1 ring-blue-200' : 'border-gray-200'
          }`}
        >
          {inner}
        </div>
        {expandable && isExpanded && expandedContent && (
          <div
            id={panelId}
            role="region"
            aria-label="Row details"
            className="rounded-lg border border-blue-200 bg-gray-50 p-3 border-l-2 border-l-blue-300 animate-in fade-in slide-in-from-top-1 duration-200"
          >
            {expandedContent}
          </div>
        )}
      </div>
    )
  }
  return (
    <div
      data-row-focus={rowId}
      className={`rounded-lg border bg-white p-2.5 space-y-1 ${
        focused ? 'border-blue-300 bg-blue-50 ring-1 ring-blue-200' : 'border-gray-200'
      }`}
    >
      {inner}
    </div>
  )
}
