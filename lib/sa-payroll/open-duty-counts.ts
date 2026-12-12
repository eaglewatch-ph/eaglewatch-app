// lib/sa-payroll/open-duty-counts.ts
//
// Per-(SA, period) open-duty counts for the reminder / digest copy ("fix N incomplete duties first"), read through the
// SAME strict scan the Open duties tab uses. The old annotation went through loadSaPayrollLedgersForPairs, which caps at
// 200 pairs (dropping the OLDEST, so exactly the old periods a reminder chases went un-annotated) and turns a failed
// read into zero rows (a quiet "no open duties" on an outage).
//
// `null` = the scan is unavailable: the caller sends the plain copy (advisory — never skip the reminder over it).

import 'server-only'
import type { SupabaseClient } from '@supabase/supabase-js'
import type { SaLedgerPair } from './ledger-batch'
import { scanOpenDuties } from './open-duty-scan'

/** key = saLedgerPairKey(pair). `nowMs` is the on-duty-now instant (a Start under 24h old is not an open duty). */
export async function openDutyCountsForPairs(
  supabase: SupabaseClient,
  pairs: SaLedgerPair[],
  nowMs: number,
): Promise<Map<string, number> | null> {
  const scan = await scanOpenDuties(supabase, pairs, { nowMs })
  if (scan.status !== 'ok') return null
  return new Map([...scan.cells].map(([key, cell]) => [key, cell.openDutyCount]))
}
