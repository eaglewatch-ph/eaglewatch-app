// Pure helper: builds the drift popup note with a "last reconciled" suffix.
// Used in both lens-runtime.tsx (coverage popup) and WorkforceSitePanel.tsx
// (workforce popup / drawer). Client-safe — no server-only imports.

import { todayPHT } from '@/lib/datetime/pht'

/** Returns a human-readable N-day difference between an ISO timestamp and today (PHT).
 *  Uses whole-day UTC date arithmetic anchored at noon UTC (stable across tz).
 *  Returns "today", "yesterday", or "N day(s) ago". */
function reconciliationAge(isoTs: string): string {
  const reconDate = new Date(isoTs).toISOString().slice(0, 10)
  // Compute today in PHT (UTC+8) as YYYY-MM-DD.
  const todayStr = todayPHT()
  // Diff anchored at noon UTC so the calendar day is stable.
  const reconMs = new Date(reconDate + 'T12:00:00Z').getTime()
  const todayMs = new Date(todayStr + 'T12:00:00Z').getTime()
  const days = Math.round((todayMs - reconMs) / 86_400_000)
  if (days <= 0) return 'today'
  if (days === 1) return 'yesterday'
  return `${days} day(s) ago`
}

/** Builds the full drift note shown in the pin popup.
 *  @param base     The base DRIFT_NOTE string.
 *  @param reconAt  The drift_reconciled_at ISO timestamp from the pin, or null/undefined.
 *  @returns        base + " · last reconciled N day(s) ago" (or "today"/"yesterday")
 *                  OR base + " · never reconciled" when absent. */
export function driftReconciledNote(base: string, reconAt?: string | null): string {
  if (!reconAt) return `${base} · never reconciled`
  return `${base} · last reconciled ${reconciliationAge(reconAt)}`
}
