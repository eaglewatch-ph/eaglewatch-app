// lib/dashboard/health/expiry-calendar-pure.ts
// Tier-5 expiry calendar (spec §4) — PURE half: types + builders, no server
// imports (vitest-safe; also importable from the 'use client' strip). The
// cache()'d loader lives in expiry-calendar.ts.

import { addDaysPHT } from '@/lib/datetime/pht'

export type ExpirySource = 'document' | 'idof'

export type ExpiryItem = {
  id: string
  source: ExpirySource
  /** YYYY-MM-DD expiry day (PHT calendar date) */
  date: string
  /** Document type label / IDOF post assignment */
  label: string
  /** Employee full name / detachment name */
  subject: string
  href: string
}

export type ExpiryDay = {
  date: string
  /** 'Thu' — noon-UTC-anchored (invariant #5) */
  dowLabel: string
  /** 'Jun 11' */
  dayLabel: string
  isToday: boolean
  docCount: number
  idofCount: number
}

export type ExpiryCalendarData = {
  /** Exactly 7 — today + 6 */
  days: ExpiryDay[]
  /** All items in the window, sorted (date → docs-first → subject) */
  items: ExpiryItem[]
  canSeeDocs: boolean
  canSeeIdof: boolean
  asOfMs: number
}

const DOW_ABBREV = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
const MONTH_ABBREV = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

export function buildExpiryDays(items: ExpiryItem[], today: string): ExpiryDay[] {
  return Array.from({ length: 7 }, (_, i) => {
    const date = addDaysPHT(today, i)
    const d = new Date(date + 'T12:00:00Z') // noon-UTC anchor — DOW stable across zones
    return {
      date,
      dowLabel: DOW_ABBREV[d.getUTCDay()],
      dayLabel: `${MONTH_ABBREV[d.getUTCMonth()]} ${d.getUTCDate()}`,
      isToday: i === 0,
      docCount: items.filter(it => it.source === 'document' && it.date === date).length,
      idofCount: items.filter(it => it.source === 'idof' && it.date === date).length,
    }
  })
}

export function sortExpiryItems(items: ExpiryItem[]): ExpiryItem[] {
  return [...items].sort((a, b) =>
    a.date !== b.date
      ? a.date.localeCompare(b.date)
      : a.source !== b.source
        ? (a.source === 'document' ? -1 : 1)
        : a.subject.localeCompare(b.subject),
  )
}
