// Server-only. The friendly half of the DAR-site rule (the database guard on
// dtr_entries is the backstop): at a DAR-owned (site, date) DMC hour edits,
// creates, deletes and add-guard are refused with a pointer to the DAR.
// Confirm/unconfirm stay allowed. The ownership rule itself lives only in SQL
// (dar_owned_dates / dar_owns_hours) — nothing here recomputes it.
import 'server-only'
import { createAdminClient } from '@/lib/supabase/admin'
import { diffDaysPHT, formatDatePHT } from '@/lib/datetime/pht'

export const DAR_CHECK_FAILED = 'Could not check this site’s DAR setting. Try again.'

/** The refusal shown for an owned date (exact text is a global constraint). */
export function darOwnedText(workDate: string): string {
  return `This site records hours in the DAR. Open the DAR for ${formatDatePHT(workDate)} to change them.`
}

/**
 * True when a supabase-js error is the dtr_entries database guard's refusal
 * (SQLSTATE 42501 + "This site records hours in the DAR. Change them in the DAR.").
 * Writers that race past darOwnedRefusal use it to show the friendly text
 * instead of the raw database error.
 */
export function isDarOwnedError(err: unknown): boolean {
  const e = err as { code?: string; message?: string } | null | undefined
  return !!e && e.code === '42501' && /records hours in the DAR/.test(e.message ?? '')
}

/**
 * The first DAR-owned date for `detachmentId` inside `range` (inclusive,
 * YYYY-MM-DD), as the refusal message — or null when no date in the range is
 * owned. FAILS CLOSED: if the ownership read errors or throws, the write is refused.
 */
export async function darOwnedRefusal(
  detachmentId: string,
  range: { from: string; to: string },
): Promise<string | null> {
  try {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data, error } = await (createAdminClient() as any)
      .rpc('dar_owned_dates', { p_detachment_ids: [detachmentId], p_from: range.from, p_to: range.to })
      .order('work_date')
      .limit(1)
    if (error) return DAR_CHECK_FAILED
    const first = data?.[0]?.work_date as string | undefined
    return first ? darOwnedText(first) : null
  } catch {
    return DAR_CHECK_FAILED
  }
}

/**
 * Add-guard variant of darOwnedRefusal: a guard added to a DMC period is only useless when EVERY
 * date in it is DAR-owned (a site that switched mid-period still has hand-entry dates, and the
 * per-cell createDtrEntry refuses the owned ones on its own). Counts the owned dates
 * `dar_owned_dates` returns against the number of days in the range; refuses (with the first
 * day's DAR pointer) only when they are equal. FAILS CLOSED like darOwnedRefusal.
 */
export async function darWholePeriodRefusal(
  detachmentId: string,
  range: { from: string; to: string },
): Promise<string | null> {
  try {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data, error } = await (createAdminClient() as any)
      .rpc('dar_owned_dates', { p_detachment_ids: [detachmentId], p_from: range.from, p_to: range.to })
    if (error || !Array.isArray(data)) return DAR_CHECK_FAILED
    const days = diffDaysPHT(range.from, range.to) + 1
    const owned = new Set((data as Array<{ work_date?: string }>).map((r) => r.work_date).filter(Boolean)).size
    return days > 0 && owned >= days ? darOwnedText(range.from) : null
  } catch {
    return DAR_CHECK_FAILED
  }
}
