// lib/uir/shortfall-reader.ts
import 'server-only'
import { createAdminClient } from '@/lib/supabase/admin'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import type { SaAccess } from '@/lib/auth'
import type { NoUirDayRow, NoUirShortfallRow } from '@/lib/uir/queue-filters'

/**
 * The reads of `uir_shortfall_by_guard` / `uir_shortfall_by_day` (#405). A guard owes 2 UIRs per duty day at ANY site, but both RPCs are
 * SECURITY INVOKER, so on an SA's session row security hides a UIR filed at another SA's site and the day reads short.
 *
 * RULE: the session read decides WHICH guards and days are shown; a service-role read with the same args only corrects their counts.
 * A non-admin reads with the service role FIRST, then on the session, so the session read runs under current row security. Only guards and
 * days it returns are shown, and a service count higher than the session's (the scope narrowed in between) is discarded. A missing service
 * key throws: the session count alone would be wrong. An admin reads on the session only (row security hides nothing from them).
 *
 * `args` must hold scope arrays (and covered-site dates) resolved on the server from the viewer's gated access. Both readers throw on any error.
 */
type Viewer = Pick<SaAccess, 'isAdmin'>

export async function readShortfallByGuard(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  session: any, access: Viewer, args: Record<string, unknown>,
): Promise<NoUirShortfallRow[]> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const read = (db: any) => fetchAllRows<NoUirShortfallRow>(() => db.rpc('uir_shortfall_by_guard', args), 1000, { tiebreak: 'guard_id' })
  if (access.isAdmin) return read(session)
  const anySite = await read(createAdminClient())
  const visible = new Map((await read(session)).map((r) => [r.guard_id, r]))
  // A guard only the session read has is complete once every site counts, so he is not listed.
  return anySite.flatMap((r) => {
    const seen = visible.get(r.guard_id)
    if (!seen) return []
    return [r.zero_days + r.one_days > seen.zero_days + seen.one_days ? seen : { ...r, home_detachment_id: seen.home_detachment_id }]
  })
}

export async function readShortfallByDay(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  session: any, access: Viewer, args: Record<string, unknown>,
): Promise<NoUirDayRow[]> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const read = async (db: any) => {
    const { data, error } = await db.rpc('uir_shortfall_by_day', args)
    if (error) throw error
    return (data ?? []) as NoUirDayRow[]
  }
  if (access.isAdmin) return read(session)
  const anySite = new Map((await read(createAdminClient())).map((r) => [r.report_date, r]))
  return (await read(session)).map((seen) => {
    const r = anySite.get(seen.report_date)
    if (!r || r.duty_guards !== seen.duty_guards || r.zero_guards + r.one_guards > seen.zero_guards + seen.one_guards) return seen
    return { ...seen, zero_guards: r.zero_guards, one_guards: r.one_guards }
  })
}
