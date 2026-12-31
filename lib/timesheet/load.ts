// lib/timesheet/load.ts
//
// The two timesheet reads. Server only, service role: the database functions are callable by nobody else. These functions gate nothing
// themselves: every caller has ALREADY gated the user, and passes as `actor` the user id the gate returned, never a value from the browser.
// The database then returns only what that user may see. A read that does not load throws; it never comes back as "no stores" or "no records".
import 'server-only'
import { createAdminClient } from '@/lib/supabase/admin'
import { chunkIds, runWindowed } from '@/lib/supabase/chunked-in'
import type { StoreRead, StoreRow } from './types'

/** timesheet_read takes at most 25 stores in one call. */
const STORES_PER_CALL = 20
const CALLS_AT_ONCE = 4

/** Every store of the list the actor may see in the half month, closed ones included (see servedStores). */
export async function loadTimesheetStores(actor: string, halfStart: string): Promise<StoreRow[]> {
  const { data, error } = await createAdminClient().rpc('timesheet_stores', { p_actor: actor, p_half_start: halfStart })
  if (error) throw new Error('timesheet stores did not load', { cause: error })
  return data as StoreRow[]
}

/** One element per asked store the actor may see, in the order asked. */
export async function loadTimesheetReads(actor: string, ids: string[], halfStart: string): Promise<StoreRead[]> {
  const admin = createAdminClient()
  const reads = await runWindowed(chunkIds([...new Set(ids)], STORES_PER_CALL), CALLS_AT_ONCE, async (chunk) => {
    const { data, error } = await admin.rpc('timesheet_read', { p_actor: actor, p_detachments: chunk, p_half_start: halfStart })
    if (error) throw new Error('timesheet reads did not load', { cause: error })
    return data as StoreRead[]
  })
  return reads.flat()
}
