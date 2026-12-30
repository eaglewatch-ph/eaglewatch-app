// The laptop layout's table: every column, one min-width, in its own sideways-scrolling box, so the page itself never scrolls sideways. The name
// (left) and the buttons (right) stay put at every width. `isolate`: a pinned cell never draws over a bar that sticks to the screen.
// `relative`: hidden screen-reader text in a scrolled-off cell stays in the box; without it a phone draws the whole page wider.
import type { ReactNode } from 'react'
import { cn } from '@/lib/utils'

/** Opaque through the row's own background (`bg-inherit`): give every row one. */
export const PIN_LEFT = 'sticky left-0 z-[1] bg-inherit shadow-[6px_0_6px_-6px_rgba(0,0,0,0.12)]'
export const PIN_RIGHT = 'sticky right-0 z-[1] bg-inherit shadow-[-6px_0_6px_-6px_rgba(0,0,0,0.12)]'
/** The pinned columns are narrow on a narrow box (the buttons stack); from lg the buttons stand on one line. */
export const NAME_COL = 'w-32 lg:w-48'
export const ACTION_COL = 'w-[7.5rem] lg:w-80'

export function PinnedTable({ label, head, children, className }: {
  label: string
  /** The `th`s of the one header row. */
  head: ReactNode
  /** One `tbody` or more. */
  children: ReactNode
  /** Another min-width for the table. */
  className?: string
}) {
  return (
    <div role="region" aria-label={label} tabIndex={0} className="@container relative isolate overflow-x-auto rounded-lg border bg-card outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50">
      <table aria-label={label} className={cn('w-full min-w-[56rem] table-fixed text-sm', className)}>
        <thead><tr className="border-b bg-card text-left text-xs text-muted-foreground">{head}</tr></thead>
        {children}
      </table>
    </div>
  )
}
