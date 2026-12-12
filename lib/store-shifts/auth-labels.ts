// lib/store-shifts/auth-labels.ts
// The Dashboard's authorization wording, shared by the pages and both PDFs so the
// two never drift (owner decision 2026-10-06, spec §8). Pure + client-safe.
import { authDateLabel } from './date-range'
import type { AuthTemporaryNote } from './auth-view'

export const AUTH_LABELS = {
  scheduledManHours: 'Scheduled (duty windows)',
  authorizedManHours: 'Authorized man-hrs (IDOF ledger)',
  authorizedHeadcount: 'Authorized (permanent IDOF)',
  headcountTip: "Permanent IDOF only. Manpower's 'Required Guards' also counts temporary IDOFs.",
  /** The store list / expanded row / CSV figure — always TODAY's permanent IDOF headcount (the list is today's stores). */
  authorizedToday: 'Authorized today (permanent IDOF)',
  authorizedTodayCsv: 'Authorized today',
} as const

export function manHoursHint(date: string): string {
  return `Scheduled = posts × duty-window hours (today). Authorized = permanent IDOF lines on ${authDateLabel(date)}: guards × each line's hours — the same basis as Manhour Deviation's Auth hours, for one day.`
}
export function idofPostsOnLabel(date: string): string { return `IDOF posts on ${authDateLabel(date)}` }
export function idofPostsWeekLabel(date: string): string { return `IDOF posts in the week of ${authDateLabel(date)}` }
export function relieversHint(asOfText: string): string {
  return `Net Required Reliever = daily authorized regular (permanent) ÷ work-rest ratio (per store). Authorized ${asOfText}.`
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`

/** Temporary IDOFs are never folded into the figures — this line says what was left out. */
export function temporaryNote(t: AuthTemporaryNote): string | null {
  if (t.augment === 0 && t.reduce === 0) return null
  const parts: string[] = []
  if (t.augment) parts.push(`+${t.augment} temporary augmentation (tenant-paid)`)
  if (t.reduce) parts.push(`−${t.reduce} temporary reduction`)
  parts.push(plural(t.stores, 'store', 'stores'))
  return `Not included: ${parts.join(' · ')}`
}

export function closedStoresNote(closedSince: number, undatedClosed: number, closedPeriod = 0): string | null {
  const parts: string[] = []
  if (closedSince) parts.push(`Includes ${plural(closedSince, 'store', 'stores')} closed since this date.`)
  if (undatedClosed) {
    parts.push(undatedClosed === 1
      ? '1 closed store has no termination date and is left out.'
      : `${undatedClosed} closed stores have no termination date and are left out.`)
  }
  if (closedPeriod) {
    parts.push(closedPeriod === 1
      ? '1 store was closed on that date (it reopened later) and is left out.'
      : `${closedPeriod} stores were closed on that date (they reopened later) and are left out.`)
  }
  return parts.length ? parts.join(' ') : null
}

/** The filtered-PDF reminder of what the (unfiltered) summary tables cover. Today both sides are the same set of
 *  stores; off-today the scheduled figures stay today's stores while the authorized figures cover the stores open
 *  on the as-of date, so the note names both. */
export function summaryCoverageNote(auth: { asOf: string; isToday: boolean; stores: unknown[] }, todayStoreCount: number): string {
  if (auth.isToday) return `Summary tables above cover all ${todayStoreCount} stores.`
  return `Summary tables above: scheduled figures cover today’s ${todayStoreCount} stores; authorized figures cover the ${auth.stores.length} stores open on ${authDateLabel(auth.asOf)}.`
}
