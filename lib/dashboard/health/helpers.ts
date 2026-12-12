// lib/dashboard/health/helpers.ts
// Pure, unit-tested helpers for the health dashboard cards.
// No Supabase imports, no server dependencies — safe to test with vitest.

import type { TenureBand } from './types'
import { addMonthsPHT } from '@/lib/datetime/pht'

/** Overdue threshold for outstanding uniform items (display-only, not a DB rule). */
export const UNIFORM_OVERDUE_DAYS = 30

/** Trailing window for the "issued last N days" stat on the Uniform Releases card. */
export const UNIFORM_ISSUED_WINDOW_DAYS = 90

/**
 * Compute the tenure band for a guard given their episode start_date and today.
 * Uses noon-UTC anchor for stable month/year math regardless of host timezone.
 *
 * @param startDate - ISO date string "YYYY-MM-DD" or null/empty
 * @param today     - ISO date string "YYYY-MM-DD" (from todayPHT())
 * @returns TenureBand
 */
export function tenureBand(startDate: string | null | undefined, today: string): TenureBand {
  if (!startDate) return 'unknown'
  const start = new Date(`${startDate}T12:00:00Z`)
  const now = new Date(`${today}T12:00:00Z`)
  if (isNaN(start.getTime())) return 'unknown'

  // Compute total months elapsed (year-part + month-part, no fractional days)
  const startYear = start.getUTCFullYear()
  const startMonth = start.getUTCMonth() // 0-indexed
  const nowYear = now.getUTCFullYear()
  const nowMonth = now.getUTCMonth()

  let months = (nowYear - startYear) * 12 + (nowMonth - startMonth)
  // Subtract 1 month if the day-of-month hasn't been reached yet this month
  // (so "2025-12-11" → "2026-06-10" = 5 months 30 days → still <6mo)
  if (now.getUTCDate() < start.getUTCDate()) {
    months -= 1
  }

  if (months < 6) return '<6mo'
  if (months < 24) return '6-24mo'
  if (months < 60) return '2-5y'
  return '5y+'
}

/**
 * Group attrition rows by YYYY-MM of their end_date.
 * Rows with null end_date are skipped.
 */
export function bucketByMonth<T extends { end_date: string | null }>(
  rows: T[],
): Record<string, T[]> {
  const buckets: Record<string, T[]> = {}
  for (const row of rows) {
    if (!row.end_date) continue
    const month = row.end_date.slice(0, 7) // "YYYY-MM"
    if (!buckets[month]) buckets[month] = []
    buckets[month].push(row)
  }
  return buckets
}

/**
 * Format a YYYY-MM bucket key as a short display label like "Jan '26".
 */
export function formatMonthLabel(yyyyMm: string): string {
  const [year, month] = yyyyMm.split('-')
  const d = new Date(`${year}-${month}-15T12:00:00Z`)
  return d.toLocaleDateString('en-PH', { month: 'short', year: '2-digit', timeZone: 'UTC' })
}

/**
 * Get the YYYY-MM string for N months before a reference YYYY-MM-DD.
 * Used to build the trailing-6-month window for attrition.
 */
export function subtractMonths(today: string, n: number): string {
  // clamp to day 01 before subtracting — prevents month-end overflow
  return addMonthsPHT(`${today.slice(0, 7)}-01`, -n).slice(0, 7)
}
