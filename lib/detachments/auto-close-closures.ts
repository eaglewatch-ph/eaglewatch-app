// lib/detachments/auto-close-closures.ts
//
// Reader for the drill page's "Closed automatically in the last 30 days" section: rows of
// detachment_auto_closures joined (in code: the table has no FK to detachments) to the store name.
//
// The page ships before the migration is applied (plan T4, R3-7), so a missing table is its own state
// ("not available yet"), not an error. Any other failure is `error`: the page shows its fixed error text.

import type { SupabaseClient } from '@supabase/supabase-js'
import { addDaysPHT, phtDayBoundsUtc } from '@/lib/datetime/pht'
import { MISSING_TABLE_CODES, hasCode } from '@/lib/deployment-stats/schema-errors'
import { selectAllInChunks } from '@/lib/supabase/chunked-in'

export const AUTO_CLOSURES_WINDOW_DAYS = 30

export type AutoClosureRow = {
  id: number
  detachmentId: string
  /** Store name; null when the store row can no longer be read. */
  name: string | null
  /** The store's last authorized-manhours day (a PHT date). */
  lastEnd: string
  /** When the job closed it (an instant). */
  closedAt: string
}

export type RecentAutoClosures =
  | { state: 'ok'; rows: AutoClosureRow[] }
  | { state: 'not_installed' }
  | { state: 'error' }

type ClosureDbRow = { id: number; detachment_id: string; last_end: string; closed_at: string }

/** Closures from the last 30 PHT days, newest first. Never throws. */
export async function loadRecentAutoClosures(sb: SupabaseClient, today: string): Promise<RecentAutoClosures> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const db = sb as any
  try {
    const { gteUtc } = phtDayBoundsUtc(addDaysPHT(today, -AUTO_CLOSURES_WINDOW_DAYS))
    const res = await db
      .from('detachment_auto_closures')
      .select('id, detachment_id, last_end, closed_at')
      .gte('closed_at', gteUtc)
      .order('closed_at', { ascending: false })
      .order('id', { ascending: false })
    if (res.error) {
      if (hasCode(res.error, MISSING_TABLE_CODES)) return { state: 'not_installed' }
      console.error('[auto-close] closures read failed', { error: res.error })
      return { state: 'error' }
    }
    const closures = (res.data ?? []) as ClosureDbRow[]

    const ids = Array.from(new Set(closures.map((c) => c.detachment_id)))
    const names = new Map<string, string | null>()
    const stores = await selectAllInChunks<{ id: string; name: string | null }>(ids, (chunk) =>
      db.from('detachments').select('id, name').in('id', chunk),
    )
    for (const s of stores) names.set(s.id, s.name)

    return {
      state: 'ok',
      rows: closures.map((c) => ({
        id: c.id,
        detachmentId: c.detachment_id,
        name: names.get(c.detachment_id) ?? null,
        lastEnd: c.last_end,
        closedAt: c.closed_at,
      })),
    }
  } catch (error) {
    if (hasCode(error, MISSING_TABLE_CODES)) return { state: 'not_installed' }
    console.error('[auto-close] closures read failed', { error })
    return { state: 'error' }
  }
}
