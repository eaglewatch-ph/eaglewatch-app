// lib/sa-payroll/day-review-copy.ts
//
// Client-safe (no imports). The fixed refusal copy of the day-review tick, shared by the server action (which returns it) and the two tick
// components (which recognise it to leave a breadcrumb and refresh once: the page they are showing is behind the data). A 'use server' file can
// only export async functions, so the strings live here.

export const DAY_CHANGED_ONE = 'This day changed while you were reading — reload and check again.'
export const DAY_CHANGED_MANY = 'Some days changed while you were reading — reload and check again.'
/** The period (ledger) fingerprint differs from the one the page was rendered with: the whole payroll moved under the page. */
export const PAYROLL_CHANGED = 'Payroll changed while ticking — reload and check again.'
export const DAY_TICK_BAD_INPUT = 'Reload this page and try again.'

/** True for a refusal that means "your page is behind the data" (a day or the whole payroll changed): the component refreshes once so the admin sees what the server now holds. */
export function isDayChangedRefusal(message: string): boolean {
  return message === DAY_CHANGED_ONE || message === DAY_CHANGED_MANY || message === PAYROLL_CHANGED
}
