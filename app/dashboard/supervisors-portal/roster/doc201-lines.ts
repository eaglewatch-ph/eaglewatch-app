// Pure label helpers for the roster's "Expired 201 Files" column / card section.
// Dependency-free + timezone-explicit (the caller passes today's PHT date) so
// the labels can be pre-formatted server-side in page.tsx and render
// hydration-stably on the client (invariant #5).
import { formatTenure } from '@/lib/tenure'
import { DOC201_SEVERE_OVERDUE_DAYS } from '@/lib/doc201/expiry'

/**
 * Past this many days a raw day count stops being readable ("512d overdue"),
 * so the label switches to the compact "1y 4m overdue" form.
 */
export const DOC201_HUMANIZE_AFTER_DAYS = 90

/** A lapse of a year or more renders in the darker red. Canonical home is
 *  lib/doc201/expiry.ts (shared with the doc201-severe-guards anomaly);
 *  re-exported here so existing importers are undisturbed. */
export { DOC201_SEVERE_OVERDUE_DAYS }

/**
 * Overdue label for a lapsed 201 doc: "142d overdue" up to the humanize
 * threshold, then "1y 4m overdue" / "5m overdue" (reusing the same compact
 * y/m formatter the Service Record tenure columns use).
 *
 * `expiryISO` / `todayISO` are "YYYY-MM-DD" PHT dates; `daysOverdue` is the
 * whole-day count already computed by the caller (positive = lapsed).
 */
export function formatDoc201Overdue(
  daysOverdue: number,
  expiryISO: string,
  todayISO: string,
): string {
  if (daysOverdue > DOC201_HUMANIZE_AFTER_DAYS) {
    // formatTenure measures elapsed whole months from the expiry date, which is
    // exactly "how long this doc has been lapsed".
    const humanized = formatTenure(expiryISO, todayISO)
    if (humanized) return `${humanized} overdue`
  }
  return `${daysOverdue}d overdue`
}

/** True when a lapse is a year or more — drives the darker red tone. */
export function isDoc201SevereOverdue(daysOverdue: number): boolean {
  return daysOverdue >= DOC201_SEVERE_OVERDUE_DAYS
}

/**
 * "Expiring soon" label for a doc that hasn't lapsed yet: "due today" on the
 * expiry date itself, otherwise "in 12d". `daysLeft` is the whole-day count
 * to expiry (0 = today).
 */
export function formatDoc201DueIn(daysLeft: number): string {
  if (daysLeft <= 0) return 'due today'
  return `in ${daysLeft}d`
}

/**
 * Which of the two mutually-exclusive 201 filter pills (if either) is active
 * on a roster section. Lives here rather than in RosterSections.tsx so this
 * pure module and the pill-group component can both reference it without a
 * circular import — RosterSections.tsx re-exports it for its own consumers.
 */
export type Doc201FilterMode = 'none' | 'expired' | 'expiring'

/**
 * Next filter mode when `clicked` is pressed while `current` is active.
 * Clicking the active mode clears it; clicking the other switches directly to
 * it (the two 201 pills are mutually exclusive — "expired AND expiring" would
 * resolve to guards carrying both, excluding everyone with only one).
 */
export function nextDoc201Mode(
  current: Doc201FilterMode,
  clicked: Exclude<Doc201FilterMode, 'none'>,
): Doc201FilterMode {
  return current === clicked ? 'none' : clicked
}

/**
 * Whether a roster filter pill (the 201 expired/expiring pair, or the On Duty
 * "Arrivals due" pill) should render. A pill normally only shows when it
 * would match at least one guard — but if it is the CURRENTLY ACTIVE filter,
 * it must keep rendering even at count zero. Otherwise a realtime refresh
 * that drops the last matching guard (or any prop change that zeroes the
 * count) unmounts the pill while the filter state stays applied, leaving the
 * user staring at an empty table with no visible control to clear it. Shown
 * at count zero it instead reads "Showing expired 201 (0)" — which explains
 * the empty table and stays clickable to clear.
 */
export function shouldShowFilterPill(count: number, isActive: boolean): boolean {
  return count > 0 || isActive
}
