import 'server-only'
import { cache } from 'react'
import { getAuthUser } from '@/lib/auth'
import { createAdminClient } from '@/lib/supabase/admin'

/**
 * Is the signed-in account ACTIVE right now? One fresh read per request
 * (React cache() is request-scoped, so a page that calls it from two loaders and
 * two permission checks reads profiles once; nothing is cached across requests).
 * Middleware caches its active verdict for 60 s, and unlinking an employee
 * keeps the account's admin roles while setting status = 'pending'. Service-role
 * actions bypass RLS (which checks is_active_user()), so they must ask
 * themselves. Fails closed.
 */
export const isActiveAccount = cache(async (): Promise<boolean> => {
  const user = await getAuthUser()
  if (!user) return false
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data, error } = await (createAdminClient() as any)
    .from('profiles').select('status').eq('id', user.id).maybeSingle()
  if (error || !data) return false
  return data.status === 'active'
})
