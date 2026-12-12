// The detachment scope of a signed-in SA on the manpower-deviation page. Pure of Next/React so it can be tested.
import { employeeForUser } from '@/lib/employees/employee-for-user'

type SvMap = Map<string, { detachment_ids: string[] }>

/**
 * `employeeId` is the SA/supervisor employee this login belongs to, matched by user_id OR linked_user_ids
 * (a second login of the same person). `detachmentIds` is ALWAYS an array: a login with no employee row, or
 * an unreadable lookup, gets an EMPTY scope, never `null` (= "no restriction", the whole client).
 */
export async function resolveSaDeviationScope(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  supabase: any,
  userId: string,
  svMap: SvMap,
): Promise<{ employeeId: string | null; detachmentIds: string[] }> {
  // employeeForUser: primary login wins, a lone alias is used, an ambiguous alias is no employee (empty scope).
  const { row: emp, error } = await employeeForUser<{ id: string }>(supabase, userId, 'id', { types: ['sa', 'supervisor'] })
  if (error) console.error('[manpower-deviation] SA employee lookup failed; showing no detachments', error)
  const id = emp?.id ?? null
  if (!id) return { employeeId: null, detachmentIds: [] }
  return { employeeId: id, detachmentIds: svMap.get(id)?.detachment_ids ?? [] }
}
