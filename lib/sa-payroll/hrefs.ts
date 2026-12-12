// lib/sa-payroll/hrefs.ts
//
// The links that open one SA's payroll sheet or open-duties list on a given period. Client-safe on purpose (no server
// imports): 'use client' menus build these too. One builder so the param order and the encoding cannot differ per call site.

const BASE = {
  payroll: '/dashboard/reports/securityassistant/payroll',
  'open-duties': '/dashboard/reports/admin/sa-payroll/open-duties',
} as const

/** `?sa=<id>[&period=<id>]` on the SA sheet (`payroll`) or the admin open-duties page (`open-duties`). An absent or empty
 *  `period` is left out, so the page falls back to its own default instead of seeing `period=`. */
export function saPayrollHref(
  base: keyof typeof BASE,
  { sa, period }: { sa: string; period?: string | null },
): string {
  const q = new URLSearchParams({ sa })
  if (period) q.set('period', period)
  return `${BASE[base]}?${q.toString()}`
}

/** The admin detail page of one SA payroll DMC. */
export function saPayrollDmcHref(dmcId: string): string {
  return `/dashboard/reports/admin/sa-payroll/${dmcId}`
}

/** One day of that DMC (the day-review page). */
export function saPayrollDayHref(dmcId: string, date: string): string {
  return `${saPayrollDmcHref(dmcId)}/day/${date}`
}

/** The printable A2 form (PDF route) of that day. */
export function saPayrollDayPrintHref(dmcId: string, date: string): string {
  return `${saPayrollDayHref(dmcId, date)}/print`
}
