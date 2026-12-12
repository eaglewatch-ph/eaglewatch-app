import 'server-only'
import { isImpersonatingStrict } from '@/lib/impersonation/is-impersonating'

/** Gate for the sidebar preference writes (open groups, favourites). The
 *  client passes the id its provider was mounted for, so a request that lands
 *  after an identity change (impersonation start/stop, sign-in as someone else)
 *  can never write the new session's row. */
export async function guardOwnPrefWrite(
  sb: { auth: { getUser: () => Promise<{ data: { user: { id: string } | null } }> } },
  ownerId: string,
): Promise<{ userId: string } | { error: string }> {
  const { data: { user } } = await sb.auth.getUser()
  if (!user) return { error: 'Not authenticated' }
  if (user.id !== ownerId) return { error: 'Signed-in user changed' }
  if (await isImpersonatingStrict()) return { error: 'Not saved while viewing as someone else' }
  return { userId: user.id }
}
