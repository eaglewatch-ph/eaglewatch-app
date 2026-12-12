// app/dashboard/reports/securityassistant/payroll/day-head-marker.ts
//
// Geometry of the red-dot "request a correction" button in the payroll grid's day header (PayrollGrid.tsx).
// The header row is one `text-xs` line (16px). The finger-sized button is 44px but sits in the row with a margin box equal to the
// row, so it overhangs the row by (44 - 16) / 2 = 14px above and below. The overhang above must fit inside the th's own top padding
// or it pokes out of the table's `overflow-x-auto` wrapper and is clipped (measured 78% tappable after #1523's z-10 fix).
// Keep these three numbers in step: DAY_HEAD_CELL_CLASS's pt-[..], MARKER_BUTTON_CLASS's -my-[..], and the 14 below.
import { TAP_ICON_ALWAYS } from '@/lib/ui/tap-target'

export const MARKER_BOX_PX = 44
export const DAY_HEAD_LINE_PX = 16

export const DAY_HEAD_CELL_CLASS =
  'scroll-mt-24 px-1 pt-[14px] pb-2 border border-slate-700 font-semibold text-center whitespace-nowrap'

// relative z-10: the weekday line below is later in the DOM and would otherwise paint over (and swallow taps on) the lower half.
export const MARKER_BUTTON_CLASS =
  `relative z-10 inline-flex items-center justify-center -mx-[18px] -my-[14px] rounded-full ${TAP_ICON_ALWAYS}`
