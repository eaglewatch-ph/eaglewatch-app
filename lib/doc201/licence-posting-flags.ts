// The chips' reader: one RPC (licence_posting_flags, INVOKER: the caller's RLS applies) returns the NON-valid, posted, in-scope people among
// a list of employee ids. The ids travel in the RPC body (a uuid[] argument), never in a URL filter, but the RPC refuses more than 500
// at a time (22023), so a roster of 1,200 is read in chunks of at most 500 (CLAUDE.md h12). A failed chunk THROWS: a roster that quietly
// shows no chips because a read failed would read as "nobody is expired" (the same reasoning as selectAllInChunks).
import type { LicenceBlockedState, LicenceVerdictState } from '@/lib/movements/licence-gate'

export const LICENCE_FLAGS_CHUNK = 500

export type LicenceFlag = { state: Exclude<LicenceVerdictState, 'valid'>; date: string | null }

type FlagsClient = {
  rpc: (fn: string, args: Record<string, unknown>) => PromiseLike<{ data: unknown; error: { code?: unknown } | null }>
}

export type { LicenceBlockedState }

/** employeeId -> flag, for the posted, in-scope people whose licence is expired / missing / pending renewal. `today` is the PHT day key the
 *  caller already holds (invariant #5: never read the clock here). */
export async function loadLicenceFlags(supabase: FlagsClient, employeeIds: readonly string[], today: string): Promise<Map<string, LicenceFlag>> {
  const out = new Map<string, LicenceFlag>()
  const ids = [...new Set(employeeIds.filter((id) => typeof id === 'string' && id.length > 0))]
  for (let i = 0; i < ids.length; i += LICENCE_FLAGS_CHUNK) {
    const { data, error } = await supabase.rpc('licence_posting_flags', { p_employee_ids: ids.slice(i, i + LICENCE_FLAGS_CHUNK), p_today: today })
    if (error) throw new Error(`licence_posting_flags failed (code ${typeof error.code === 'string' ? error.code : 'unknown'})`)
    for (const r of (Array.isArray(data) ? data : []) as Array<Record<string, unknown>>) {
      const state = r.state
      if (typeof r.employee_id !== 'string' || (state !== 'expired' && state !== 'missing' && state !== 'pending_renewal')) continue
      out.set(r.employee_id, { state, date: typeof r.licence_expiry_date === 'string' ? r.licence_expiry_date : null })
    }
  }
  return out
}
