// lib/movements/type-chip-window.ts
//
// Window options for the Guard Movement queue's "By movement type" chip row.
// The chips used to show all-time totals over the entire
// guard_movement_reports table (cancelled/withdrawn included), which read as
// "guards currently in this state" but was really "reports ever filed" —
// e.g. 308 AWOL (Unverified) chips vs 6 guards actually in that status.
// The counts are now scoped to a filed-date (created_at, PHT) window and
// exclude void rows; these helpers own the window vocabulary + date math.

import { addDaysPHT } from '@/lib/datetime/pht'

export const TYPE_CHIP_WINDOWS = ['30d', 'month', 'all'] as const
export type TypeChipWindow = (typeof TYPE_CHIP_WINDOWS)[number]

export const DEFAULT_TYPE_CHIP_WINDOW: TypeChipWindow = '30d'

export const TYPE_CHIP_WINDOW_LABEL: Record<TypeChipWindow, string> = {
  '30d': 'Last 30 days',
  month: 'This month',
  all: 'All time',
}

/** Caption shown next to the chip-row heading — spells out what the big
 *  number counts so the row can't be misread as "guards currently out". */
export const TYPE_CHIP_WINDOW_CAPTION: Record<TypeChipWindow, string> = {
  '30d': 'reports filed in the last 30 days',
  month: 'reports filed this month',
  all: 'all reports ever filed',
}

export function parseTypeChipWindow(raw: string | undefined): TypeChipWindow {
  return (TYPE_CHIP_WINDOWS as readonly string[]).includes(raw ?? '')
    ? (raw as TypeChipWindow)
    : DEFAULT_TYPE_CHIP_WINDOW
}

/**
 * Inclusive start date (PHT "YYYY-MM-DD") for a chip window, or null for the
 * unbounded "all" window. `today` is the current PHT date (todayPHT()).
 * '30d' spans 30 calendar days ending today (today − 29 … today).
 */
export function typeChipWindowStart(win: TypeChipWindow, today: string): string | null {
  switch (win) {
    case '30d':
      return addDaysPHT(today, -29)
    case 'month':
      return `${today.slice(0, 7)}-01`
    case 'all':
      return null
  }
}
