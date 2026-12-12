import type { ReactNode } from 'react'

// Shared look of the Manage Users tables: one card, one header style, one cell padding.
export const TH = 'text-left px-3 py-2 font-semibold whitespace-nowrap'
export const TD = 'px-3 py-2.5'
// Pins the Action column to the right edge of the sideways scroller. The background must be
// solid so scrolled-under cells don't show through: the header uses gray-50 (the <thead>); a body
// cell takes PIN_CELL plus a state-aware solid bg (rows are `group/row`; see PIN_BG), like RankedSection's stickyBg.
export const PIN_HEAD = 'sticky right-0 z-10 bg-gray-50 border-l border-gray-200'
export const PIN_CELL = 'sticky right-0 z-10 border-l border-gray-100'
export const PIN_BG = 'bg-white group-hover/row:bg-gray-50'
export const MOBILE_CARD = 'bg-white rounded-xl border border-gray-200 p-4 space-y-3'

// Desktop table card. Deliberately NO fixed height / inner vertical scroller: the page grows
// with the chosen "Rows per page" (a `max-h` box hid the extra rows inside a nested scroller,
// so picking 25/50/100 looked like it did nothing). overflow-x-auto still lets a narrow
// viewport scroll sideways instead of clipping columns.
export default function TableShell({
  minWidth,
  head,
  children,
}: {
  minWidth: number
  head: ReactNode
  children: ReactNode
}) {
  return (
    <div className="hidden md:block bg-white rounded-xl border border-gray-200 overflow-x-auto">
      <table className="text-sm w-max md:w-full" style={{ minWidth: `${minWidth}px` }}>
        <thead className="bg-gray-50 text-xs uppercase tracking-wider text-gray-500 border-b border-gray-200">
          <tr>{head}</tr>
        </thead>
        <tbody className="divide-y divide-gray-100">{children}</tbody>
      </table>
    </div>
  )
}
