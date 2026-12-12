'use server'

// Server-side resolver used by each queue page.tsx to decide whether to apply
// a default view on a clean open. Returns the querystring to redirect to, or
// null (no redirect) when there are filter params already, a ?view=none
// sentinel is present, or no default resolves.

import { createClient } from '@/lib/supabase/server'
import { requireAdmin } from '@/lib/auth'
import { getAdminUserId } from '@/lib/dashboard/auth'
import { getOrCreatePrefs } from '@/lib/dashboard/user-prefs'
import { hasFilterParams } from './filter-params'
import { resolveDefaultViewQuery } from './resolve-default'
import type { SavedView } from './types'

const SELECT_COLS = 'id, page_key, name, query, scope, owner_id, is_team_default'

/**
 * @param pageKey  queue config storageKey
 * @param params   the page's resolved searchParams (plain object)
 * @returns the querystring to redirect to, or null
 */
export async function resolvePageDefaultRedirect(
  pageKey: string,
  params: Record<string, string | string[] | undefined>,
): Promise<string | null> {
  // Build a URLSearchParams from the incoming params to reuse the shared
  // filter detection. `view=none` (and pagination) don't count as filters.
  const sp = new URLSearchParams()
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined) continue
    if (Array.isArray(v)) v.forEach((x) => sp.append(k, x))
    else sp.append(k, v)
  }
  // Explicit "show everything" escape hatch, or the user already has filters.
  if (params.view === 'none' || hasFilterParams(sp)) return null

  await requireAdmin()
  const userId = await getAdminUserId()
  const supabase = await createClient()

  // saved_views + user prefs are independent — fetch in parallel. This helper
  // runs on every clean open of the employees / detachments / guard-movement
  // queues, so the saved round-trip is paid back three times over.
  const [{ data: rows }, prefs] = await Promise.all([
    (supabase as any).from('saved_views').select(SELECT_COLS).eq('page_key', pageKey),
    getOrCreatePrefs(userId),
  ])
  const views = (rows ?? []) as SavedView[]
  const personalDefaultId =
    ((prefs as any).default_view_ids?.[pageKey] as string | undefined) ?? null

  return resolveDefaultViewQuery({ personalDefaultId, views })
}
