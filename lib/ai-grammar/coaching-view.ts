// Pure view helpers for the guard coaching card (3c). Shapes come from getGuardCoaching (spec §17.4.4 O13).
import type { GuardCoaching, DateRange } from '@/app/dashboard/reports/securityassistant/_shared/ai-grammar-actions'
import { addDaysPHT } from '@/lib/datetime/pht'
import { CATEGORY_LABELS, isCategory } from './categories'
import { rateCell } from './rates-format'

/** 12 months of context for the trend; the pairs list is already capped at the newest 200 server-side. */
export const COACHING_WINDOW_DAYS = 365

export function coachingRange(todayPht: string): DateRange {
  return { from: addDaysPHT(todayPht, -(COACHING_WINDOW_DAYS - 1)), toExclusive: addDaysPHT(todayPht, 1) }
}

export function isEmptyCoaching(c: GuardCoaching): boolean {
  return Object.keys(c.categories).length === 0 && c.monthlyTrend.length === 0 && c.pairs.length === 0
}

export function categoryRows(categories: GuardCoaching['categories']): { label: string; count: number }[] {
  return Object.entries(categories)
    .map(([key, count]) => ({ label: isCategory(key) ? CATEGORY_LABELS[key] : key, count: Number(count) }))
    .sort((a, b) => b.count - a.count || a.label.localeCompare(b.label))
}

/** "YYYY-MM" → "Oct 2026", anchored at noon UTC and formatted in PHT so the host zone never moves the month. */
export function monthLabel(month: string): string {
  return new Date(`${month}-01T12:00:00Z`).toLocaleDateString('en-PH', { month: 'short', year: 'numeric', timeZone: 'Asia/Manila' })
}

export function trendRows(trend: GuardCoaching['monthlyTrend']) {
  return trend.map((t) => ({ month: t.month, label: monthLabel(t.month), checked: t.checked, proposed: t.proposed, cell: rateCell(t.proposed, t.checked) }))
}
