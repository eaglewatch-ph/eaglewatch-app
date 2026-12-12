// lib/sa-payroll/corrections/dmc-fixes.ts  (SERVER-ONLY)
// The applied / reverted sound-off fixes that touch one DMC's payroll period: the list behind the "Sound-off fixes" card on the DMC review page.
// Same data as the Corrections page (loadCorrectionsList, service role AFTER the page gate) narrowed with the SAME rule the queue pill's count uses
// (period-touch.ts fixTouchesPeriod: a Start or End of the fix's duty falls, by PHT date, inside the period; instants from the stored target snapshot and the COMMITTED time reviewer_proposed_at ?? proposed_at),
// so the pill number and the card never disagree. Strict: a failed read or an unreadable stored instant is { ok: false }, never a shorter list.
// The list read is BOUNDED in the query to this period's PHT window plus the correction-shape slack (fix-window.ts); the in-memory rule below is still the only judge.
// proposed_at / reviewer_proposed_at are timestamptz, so the list's iso() cannot null a stored value and the card / count parity holds (an unparseable
// instant can only come from target_snapshot, which both paths reject). Never rejects: the page's Promise.all must survive any failure here.
import 'server-only'
import type { SupabaseClient } from '@supabase/supabase-js'
import { loadCorrectionsList, type CorrectionListItem } from './history'
import { fixWindowFor } from './fix-window'
import { fixTouchesPeriod } from './period-touch'

export type DmcFixesResult = { ok: true; items: CorrectionListItem[] } | { ok: false }

export async function loadDmcFixes(
  admin: SupabaseClient, a: { saId: string; periodStart: string; periodEnd: string },
): Promise<DmcFixesResult> {
  const period = { start_date: a.periodStart, end_date: a.periodEnd }
  try {
    const list = await loadCorrectionsList(admin, { saId: a.saId, window: fixWindowFor([period]) ?? undefined })
    if (!list.ok) return { ok: false }
    return {
      ok: true,
      // status first: a waiting / declined request is never attributed, so its (not yet committed) instants are never read
      items: list.items.filter((i) => (i.status === 'applied' || i.status === 'reverted') && fixTouchesPeriod(i, period)),
    }
  } catch (error) {
    console.error('[sa-payroll/corrections] dmc fixes attribution failed', { error })
    return { ok: false }
  }
}
