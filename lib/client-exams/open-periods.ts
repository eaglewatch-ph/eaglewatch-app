// Which quarters the client exam summary offers, read from the DB.
//
// The list used to be a constant in `periods.ts`, so opening a new quarter took
// a deploy. It now lives in `client_exam_periods`, one row per (client, quarter)
// with an `is_open` flag an admin flips from the page itself.
//
// Every read degrades to `FALLBACK_PERIOD_KEYS` rather than to nothing: an
// empty table or a failed request must not leave the page with zero quarters
// and no way back.

import { openPeriodKeys } from './periods'

/** Open quarters for a client, oldest → newest. Never returns an empty list. */
export async function loadOpenPeriodKeys(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  supabase: any,
  clientId: string,
): Promise<string[]> {
  const { data, error } = await supabase
    .from('client_exam_periods')
    .select('period')
    .eq('client_id', clientId)
    .eq('is_open', true)
    .order('period')

  if (error) return openPeriodKeys(null)
  return openPeriodKeys(((data ?? []) as { period: string }[]).map((r) => r.period))
}
