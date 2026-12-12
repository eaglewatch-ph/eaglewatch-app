// lib/nav/nav-counts.ts
//
// Reader for the `nav_counts()` RPC. Always swallows errors and
// returns zeros — the sidebar must NEVER blow up because of a
// nav-count failure. The RPC itself is one round-trip with three
// indexed sub-counts; cheap to call on every server render.

import { createClient } from '@/lib/supabase/server'

export type NavCounts = {
  pendingMovements: number
  pendingRequests:  number
  openDeviations:   number
}

const ZERO: NavCounts = { pendingMovements: 0, pendingRequests: 0, openDeviations: 0 }

/** `strict` (the /api/nav/count route): a database error or empty answer throws instead of reading as zeros. */
export async function readNavCounts({ strict = false }: { strict?: boolean } = {}): Promise<NavCounts> {
  try {
    const supabase = await createClient()
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data, error } = await (supabase as any).rpc('nav_counts').single()
    if (error || !data) {
      if (strict) throw error ?? new Error('nav_counts returned no row')
      return ZERO
    }
    return {
      pendingMovements: Number(data.pending_movements) || 0,
      pendingRequests:  Number(data.pending_requests)  || 0,
      openDeviations:   Number(data.open_deviations)   || 0,
    }
  } catch (e) {
    if (strict) throw e
    return ZERO
  }
}
