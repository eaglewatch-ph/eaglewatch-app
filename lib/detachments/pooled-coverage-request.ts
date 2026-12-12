import 'server-only'
import { cache } from 'react'
import { createClient } from '@/lib/supabase/server'
import { loadPooledCoverageAll } from '@/lib/detachments/effective-required-today'

// ONE pooled-coverage read per server render. "IDOF gaps right now" and "Lacking Regular Guards" render in the same
// admin-home RSC pass and both need loadPooledCoverageAll(today) (~60 queries); React cache() is request-scoped in
// Server Components, so the second card reuses the first's promise. Outside a render (a POST to the action) cache()
// does not memoize and this is just one read. Not a 'use server' module: this is a loader, not an action.
export const getRequestPooledCoverageAll = cache(async (today: string) =>
  loadPooledCoverageAll(await createClient(), today))
