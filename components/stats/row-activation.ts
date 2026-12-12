// components/stats/row-activation.ts
// The app-wide clickable-row pattern for the two statistics dashboards, in one
// place because eleven tables across components/{stats,uir-stats,ci-stats} all
// drill on a whole `<tr>`. Copied from the shape ResponsiveTable.tsx and
// expiring-files/overview/RankedSection.tsx already use: tabIndex + Enter/Space
// + a focus ring, with both handlers ignoring events that came from an
// interactive child (a link or button inside a cell fires its own action, and
// would otherwise ALSO drill the row).
//
// A drillable row that is mouse-only is not a cosmetic gap: the drill panel is
// the only way to reach the rows behind a chart, so a keyboard user has no
// route to them at all.
//
// ARIA is deliberately left off, exactly as RankedSection leaves it off:
// `aria-selected` is not valid on a plain <tr>, and role="button" on a row
// would break the table's own row semantics. The pointer + focus ring is the
// affordance; the first cell already renders as a link-coloured label.
import type { KeyboardEvent, MouseEvent } from 'react'

/** Tailwind for a row that can be activated: pointer affordance + a visible focus ring. */
export const ROW_ACTIVATION_CLASS =
  'cursor-pointer hover:bg-gray-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-blue-500'

const INTERACTIVE = 'button,a,input,textarea,select,[role="button"]'

/**
 * Props for a `<TableRow>` whose whole row drills. Pass `undefined` (or nothing)
 * for a row that is NOT activatable and the row stays inert — no tabIndex, so it
 * never becomes an empty tab stop.
 */
export function rowActivation(onActivate?: (() => void) | null | false) {
  if (!onActivate) return {}
  return {
    tabIndex: 0,
    onClick: (e: MouseEvent) => {
      if ((e.target as HTMLElement).closest(INTERACTIVE)) return
      onActivate()
    },
    onKeyDown: (e: KeyboardEvent) => {
      if (e.key !== 'Enter' && e.key !== ' ') return
      if ((e.target as HTMLElement).closest(INTERACTIVE)) return
      e.preventDefault()
      onActivate()
    },
  }
}
