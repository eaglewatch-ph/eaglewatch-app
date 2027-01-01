import 'server-only'
import { createAdminClient } from '@/lib/supabase/admin'

/**
 * The address on the signed-in person's own profile, for mail an action sends to the person who pressed the button. Read by the
 * server: pass the user id your own gate returned, never one taken from a request. `failed` (an error, no reply or a rejected
 * read) is not "no address": send nothing.
 */
export async function readOwnProfileEmail(userId: string): Promise<{ email: string | null } | { failed: true }> {
  try {
    const { data, error, status } = await createAdminClient().from('profiles').select('email').eq('id', userId).maybeSingle()
    if (error || status === 0) {
      console.error('[own-profile-email] read failed', { userId, error })
      return { failed: true }
    }
    return { email: (data as { email: string | null } | null)?.email?.trim() || null }
  } catch (error) {
    console.error('[own-profile-email] read failed', { userId, error })
    return { failed: true }
  }
}
