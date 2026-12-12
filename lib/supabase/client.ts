import { createBrowserClient } from '@supabase/ssr'
import type { Database } from '@/types/database'
import type { SupabaseClient } from '@supabase/supabase-js'

// Module-scoped singleton. Multiple components on the same page were each
// instantiating their own client, and each instance independently raced for
// the auth-token lock during refresh — surfacing as "Lock ... was released
// because another request stole it" in Sentry. One client per tab fixes it.
let cached: SupabaseClient<Database> | null = null

export function createClient(): SupabaseClient<Database> {
  if (cached) return cached
  cached = createBrowserClient<Database>(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!
  )
  return cached
}
