// app/dashboard/supervisors-portal/roster/GuardRowActions.tsx
'use client'

// Per-row quick-file actions on the supervisor roster. Renders INLINE buttons
// (not a "⋯" kebab) because each row has at most three actions — File
// movement / File request / Movements & Requests — so they fit without
// overflowing. Items + gating come from the pure `rosterRowActions` helper;
// the file-movement/file-request flows are owned by RosterTable (openMovement
// → MovementModal, openRequest → FileRequestShortcut), so this component only
// dispatches for those two. The `history` action is a plain navigation Link
// to the Movements & Requests tab, pre-filtered to this guard — no callback.
//
// Lives in its own trailing "Action" column (see RosterSections.tsx). On dense
// admin queues (Movements / Requests / IAS / DAR) the kebab stays — there the
// row has 4-6 actions and inline buttons would break the layout on mobile.
import Link from 'next/link'
import { ArrowRightLeft, CalendarPlus, History } from 'lucide-react'
import type { GuardRow } from './types'
import { rosterRowActions, type RosterRowActionKey } from './row-actions'
import { TAP_ALWAYS } from '@/lib/ui/tap-target'
import { useCanFileMovements } from './movement-access'

const ICON = {
  movement: ArrowRightLeft,
  request: CalendarPlus,
  history: History,
} as const

// Per-action button colorway — movement = blue, request = emerald, history =
// neutral gray (it's a lookup, not a filing action) — so they read as
// distinct at a glance even on a crowded row.
const STYLE: Record<RosterRowActionKey, string> = {
  movement: 'text-blue-700 border-blue-300 hover:bg-blue-50',
  request: 'text-emerald-700 border-emerald-300 hover:bg-emerald-50',
  history: 'text-gray-700 border-gray-300 hover:bg-gray-50',
}

export default function GuardRowActions({
  g,
  section,
  isAdmin,
  canFileMovement,
  onFileMovement,
  onFileRequest,
  compact = false,
}: {
  g: GuardRow
  section: 'on_duty' | 'on_leave' | 'out'
  isAdmin: boolean
  canFileMovement: boolean
  onFileMovement: (g: GuardRow) => void
  onFileRequest: (g: GuardRow) => void
  /** Table rows pass true: smaller buttons with the "File " prefix dropped
   *  ("Movement" / "Request") so BOTH fit on one line inside the fixed Action
   *  column and every table's rows stay the same compact height. The card
   *  view keeps the full-size labeled buttons (phone tap targets). */
  compact?: boolean
}) {
  // The roster-wide movement right (admin without Deployment edit) hides the action everywhere.
  const canFileMovements = useCanFileMovements()
  const items = rosterRowActions({ section, isAdmin, canFileMovement: canFileMovement && canFileMovements })
  if (items.length === 0) return <span className="text-gray-300">—</span>

  const code = g.guardCode || g.fullName
  // Both variants hit the full 44px tap floor (TAP_ALWAYS) — compact only
  // shrinks the horizontal padding/label so 2-3 actions still fit on one
  // line in the Action column; the row is free to grow taller for it.
  const sizeCls = compact ? 'px-1.5 py-0.5 text-[11px]' : 'px-2.5 py-1 text-xs'
  const buttonCls = `inline-flex items-center gap-1 rounded-md border bg-white font-medium whitespace-nowrap ${sizeCls} ${TAP_ALWAYS}`
  return (
    <div className={`flex flex-wrap items-center ${compact ? 'gap-1' : 'gap-1.5'}`}>
      {items.map((item) => {
        const Icon = ICON[item.key]
        // Compact table rows shorten labels so all buttons fit on one line;
        // the full label survives in the title tooltip.
        const label = compact
          ? item.key === 'history'
            ? 'History'
            : item.label.replace(/^File /, '').replace(/^\w/, (m) => m.toUpperCase())
          : item.label
        if (item.key === 'history') {
          return (
            <Link
              key={item.key}
              href={`/dashboard/supervisors-portal/movements-requests?det=${g.detachmentId}&mv_q=${encodeURIComponent(code)}&rq_q=${encodeURIComponent(code)}`}
              title={compact ? item.label : undefined}
              className={`${buttonCls} ${STYLE[item.key]}`}
            >
              <Icon className="h-3.5 w-3.5" aria-hidden />
              {label}
            </Link>
          )
        }
        return (
          <button
            key={item.key}
            type="button"
            onClick={() => {
              if (item.key === 'movement') onFileMovement(g)
              else onFileRequest(g)
            }}
            title={compact ? item.label : undefined}
            className={`${buttonCls} ${STYLE[item.key]}`}
          >
            <Icon className="h-3.5 w-3.5" aria-hidden />
            {label}
          </button>
        )
      })}
    </div>
  )
}
