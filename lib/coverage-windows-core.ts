// lib/coverage-windows-core.ts
//
// Pure window arithmetic for lib/coverage-windows.ts (kept free of server-only so unit tests and client-safe code can import it).

import { phtDateOf } from '@/lib/datetime/pht'

/** One non-revoked coverage window of the viewer: dates are PHT calendar days, YYYY-MM-DD, inclusive at both ends. */
export type CoverageWindow = { detachmentId: string; from: string; until: string }

/** A window of the viewer covers `detachmentId` on the calendar day `date` (YYYY-MM-DD). */
export function isCoveredOn(windows: readonly CoverageWindow[], detachmentId: string, date: string): boolean {
  return windows.some((w) => w.detachmentId === detachmentId && date >= w.from && date <= w.until)
}

/**
 * Detachments the viewer covers on at least one day of [from, to] (inclusive, YYYY-MM-DD): a window overlaps the period when
 * it starts on or before `to` and ends on or after `from`. RLS still filters each row by its own date, so this only decides
 * which sites a READ may ask about.
 */
export function coveredDetachmentIdsOverlapping(windows: readonly CoverageWindow[], from: string, to: string): string[] {
  const out = new Set<string>()
  for (const w of windows) if (w.from <= to && w.until >= from) out.add(w.detachmentId)
  return [...out]
}

/** The viewer is covering `detachmentId` on the Manila calendar date of the instant `iso` (the UIR policy's date test). */
export function coversInstant(windows: readonly CoverageWindow[], detachmentId: string | null | undefined, iso: string | null | undefined): boolean {
  if (!detachmentId || !iso) return false
  return isCoveredOn(windows, detachmentId, phtDateOf(iso))
}
