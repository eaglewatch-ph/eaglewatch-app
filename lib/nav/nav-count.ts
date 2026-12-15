// lib/nav/nav-count.ts
import 'server-only'

import { readNavCounts } from './nav-counts'
import { countOutGuards, countOutGuardsNeedingAction, countOpenNcTags, countNewWebsiteLeads } from './extra-counts'
import { createAdminClient } from '@/lib/supabase/admin'
import { loadSevenDayPendingCount } from '@/lib/seven-day/load'
import type { SevenDayClientKind } from '@/lib/seven-day/types'

/**
 * The server side of <LiveCountBadge>'s in-place refresh, served by
 * GET /api/nav/count (app/api/nav/count/route.ts). It used to be a Server
 * Action, which goes through the App Router's single action queue, duplicates
 * a page's unrevealed streamed parts when dispatched mid-stream, and is
 * invalidated by every deploy (Sentry EWIAPP-D) — a plain route handler has
 * none of those problems.
 *
 * Plain functions, no auth: the route owns the admin gate, and the SSR badge
 * loader (nav-badges.ts) already branches on the viewer's role.
 */
export const LIVE_COUNT_KEYS = [
  'pendingMovements',
  'outGuards',
  'outGuardsNeedAction',
  'openNcTags',
  'newWebsiteLeads',
  'pendingUsers',
  'sevenDayPending',
] as const

export type LiveCountKey = (typeof LIVE_COUNT_KEYS)[number]

export function isLiveCountKey(value: unknown): value is LiveCountKey {
  return typeof value === 'string' && (LIVE_COUNT_KEYS as readonly string[]).includes(value)
}

/** Non-admin profiles with no linked employee row. SECURITY DEFINER RPC — the
 *  client-side anti-join it replaced was truncated by PostgREST's 1000-row
 *  default and produced a phantom count. Service-role client: the RPC lost its
 *  `authenticated` grant (it gated only on is_active_user(), which any active
 *  guard passes), so the only callers are server code that has already
 *  established the viewer is an admin — the route's gate, or nav-badges.ts's
 *  `isAdmin` branch.
 *
 *  `strict`: an RPC error (or a non-number answer) throws instead of reading as
 *  0. The SSR loader keeps the tolerant default so a blip never breaks the
 *  sidebar; the route is strict so a failing read can never be shown as
 *  "nothing pending". */
export async function readPendingUsersCount({ strict = false }: { strict?: boolean } = {}): Promise<number> {
  try {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data, error } = await (createAdminClient() as any).rpc('pending_users_count')
    if (error) throw error
    if (typeof data !== 'number') throw new Error('pending_users_count returned a non-number')
    return data
  } catch (e) {
    if (strict) throw e
    return 0
  }
}

/**
 * One badge count, STRICT: a database error throws (the route answers 500 and
 * the badge keeps its last number, marks itself stale and retries) — it is never
 * folded into a 0. The tolerant SSR readers (`loadNavBadges`) call the same
 * query functions without `strict`.
 */
export async function readLiveCount(key: LiveCountKey, opts: { sevenDayClient?: SevenDayClientKind | null } = {}): Promise<number> {
  switch (key) {
    case 'pendingMovements':
      return (await readNavCounts({ strict: true })).pendingMovements
    case 'outGuards':
      return await countOutGuards({ strict: true })
    case 'outGuardsNeedAction':
      return await countOutGuardsNeedingAction({ strict: true })
    case 'openNcTags':
      return await countOpenNcTags({ strict: true })
    case 'newWebsiteLeads':
      return await countNewWebsiteLeads({ strict: true })
    case 'pendingUsers':
      return await readPendingUsersCount({ strict: true })
    case 'sevenDayPending': {
      // The viewer's own count (an SA: their pending + returned days, an approver: days and advance requests for approval; the database
      // answers 0 to anyone else), read with the CALLER's session, never the service role. A failed read throws: never a confident 0.
      const r = await loadSevenDayPendingCount(opts.sevenDayClient ?? null)
      if ('error' in r) throw new Error('seven_day_pending_count failed')
      return r.data
    }
  }
}
