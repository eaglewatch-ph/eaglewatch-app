import type { classifyDivergence } from '@/lib/soundoff/prescribed'

/** The longest reason the End carries in the x-ew-end-report header. The form caps the two reason fields at this length; a longer one is refused (R2-B3), never cut. The database cuts at the same length as a backstop for direct API calls. */
export const END_REPORT_REASON_MAX = 1000

export type EndReportParse =
  | { ok: true; reason: string | null; relief: 'yes' | 'no' | null }
  | { ok: false; refusal: 'missing' | 'blank' | 'too_long' }

/**
 * Reads the duty extension / undertime answer an End form posted (extension_reason + relief_arrived, or undertime_reason + undertime_relief_arrived).
 * `kind` is what the SERVER's arithmetic says is due, not what the form asked: a stale form can prompt for the wrong one (the guard changed store
 * after typing), so the reason / relief the guard actually gave is carried across from the other pair rather than dropped. Shared by the filing
 * action and the own End edit so both refuse the same way:
 *  - 'missing': a report is due and the form posted neither reason field (it never asked);
 *  - 'blank': it posted a reason field but it holds only spaces;
 *  - 'too_long': over END_REPORT_REASON_MAX (counted in characters, like the form's maxLength).
 * Returns the trimmed reason; no report due returns nulls.
 */
export function parseEndReportForm(formData: FormData, kind: ReturnType<typeof classifyDivergence>): EndReportParse {
  if (kind === 'none') return { ok: true, reason: null, relief: null }
  const extensionReason = formData.get('extension_reason') as string | null
  const extensionRelief = formData.get('relief_arrived') as string | null
  const undertimeReason = formData.get('undertime_reason') as string | null
  const undertimeRelief = formData.get('undertime_relief_arrived') as string | null
  const [mine, other] = kind === 'extension' ? [extensionReason, undertimeReason] : [undertimeReason, extensionReason]
  const reason = mine?.trim() || other?.trim() || ''
  if (!reason) return { ok: false, refusal: extensionReason !== null || undertimeReason !== null ? 'blank' : 'missing' }
  if (Array.from(reason).length > END_REPORT_REASON_MAX) return { ok: false, refusal: 'too_long' }
  const relief = (kind === 'extension' ? extensionRelief ?? undertimeRelief : undertimeRelief ?? extensionRelief)
  return { ok: true, reason, relief: relief === 'yes' ? 'yes' : 'no' }
}
