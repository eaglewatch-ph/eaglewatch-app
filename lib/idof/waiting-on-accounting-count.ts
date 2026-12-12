// lib/idof/waiting-on-accounting-count.ts
//
// Count behind the IDOF hub Waiting on Accounting tab's pill. Same rule as that tab's ledger
// (applyWaitingOnAccounting) on the same base rows the History Log reads (idof_entries joined to its
// detachment, no other default scoping), so the pill equals the tab's row count. `today` is the
// server's PHT date (invariant #5), never a client clock.

import { createClient } from '@/lib/supabase/server'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import { readFailed } from '@/lib/sa-payroll/read-failed'
import { applyWaitingOnAccounting } from './history-filters'

/** HEAD count, no rows shipped. Mirrors history-query's `detachment:detachments!inner` join. */
export const WAITING_COUNT_SELECT = 'id, detachment:detachments!inner(id)'

/** `null` = the read was lost (UNKNOWN, never 0): the pill shows "?" instead of a hidden zero. The failure is logged. */
export async function countIdofWaitingOnAccounting(): Promise<number | null> {
  try {
    const supabase = await createClient()
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const query = (supabase as any).from('idof_entries').select(WAITING_COUNT_SELECT, { count: 'exact', head: true })
    const res = await applyWaitingOnAccounting(query, getRequestTodayPHT())
    if (readFailed(res)) {
      console.error('[nav] IDOF waiting-on-Accounting count failed', { code: res.error?.code, status: res.status })
      return null
    }
    return res.count ?? 0
  } catch (error) {
    console.error('[nav] IDOF waiting-on-Accounting count threw', { error })
    return null
  }
}
