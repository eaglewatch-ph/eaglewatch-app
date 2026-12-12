// lib/dashboard/actions/my-sites.ts
//
// Server actions for the "My Sites" feature: per-user pinned detachments.
// Persisted as uuid[] on dashboard_user_prefs.pinned_detachments (migration
// 20260527010000). Pin and unpin are single atomic statements in the
// pin_detachment / unpin_detachment RPCs (20261009170000), which also enforce
// the cap of 10 (c_max); MAX_PINNED here only words the message and is
// asserted equal to c_max by __tests__/my-sites-pinned.test.ts.
//
// Surfaces:
//   - Launchpad "My Sites" panel (getPinnedDetachments)
//   - Star button on detachment detail page (pin/unpinDetachment)
//   - "?my_sites=1" filter on the detachments list, map, CSV export and bulk resolver (readPinnedDetachmentIds)
//   - Pin-star state on the detachment detail page (getPinnedDetachmentIds)
//
// V3 Admin Dashboard Phase 2, Batch 2B.

'use server'

import { createClient } from '@/lib/supabase/server'
import { gate, rateLimitError } from '@/lib/rate-limit/wrap'
import { getAuthUser } from '@/lib/auth'
import { UUID_RE } from '@/lib/uuid'

const MAX_PINNED = 10

/** A pinned site resolved for display (Launchpad "My Sites", Cmd-K "Pinned"). */
export interface PinnedSite {
  id: string
  name: string
  city: string | null
  area: string | null
  client_name: string | null
}

interface PinnedSiteRow {
  id: string
  name: string | null
  city: string | null
  area: string | null
  // PostgREST types a to-one embed as an object, but tolerate an array too.
  clients: { name: string | null } | { name: string | null }[] | null
}

/**
 * Returns the current user's pinned detachment IDs (in pin order). FAIL-OPEN: a read error returns [] and never
 * throws — only for cosmetic callers (the detail page's pin-star state), where a missing pin merely shows an
 * unfilled star. Anything that filters, exports or writes by the pin set must use readPinnedDetachmentIds().
 */
// authz-ok: self-scoped — read is filtered .eq('user_id', user.id); returns [] when unauthenticated.
export async function getPinnedDetachmentIds(): Promise<string[]> {
  const user = await getAuthUser()
  if (!user) return []
  const supabase = await createClient()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data } = await (supabase as any)
    .from('dashboard_user_prefs')
    .select('pinned_detachments')
    .eq('user_id', user.id)
    .maybeSingle()
  return (data?.pinned_detachments ?? []) as string[]
}

/**
 * Returns the current user's pinned detachment IDs (in pin order), FAIL-CLOSED: THROWS a readable Error when the
 * read fails (including a transport failure, status 0) so a failed read can never look like "no pins". Used by the
 * "?my_sites=1" list, map, CSV export and bulk resolver, which would otherwise show/export/act on an empty set.
 * Returns [] only when unauthenticated or there is genuinely no row / no pins.
 */
// authz-ok: self-scoped — read is filtered .eq('user_id', user.id); returns [] when unauthenticated.
export async function readPinnedDetachmentIds(): Promise<string[]> {
  const user = await getAuthUser()
  if (!user) return []
  const supabase = await createClient()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data, error } = await (supabase as any)
    .from('dashboard_user_prefs')
    .select('pinned_detachments')
    .eq('user_id', user.id)
    .maybeSingle()
  if (error) throw new Error(`Could not read your pinned sites: ${error.message || 'connection failed'}`)
  return (data?.pinned_detachments ?? []) as string[]
}

/**
 * Returns pinned detachments resolved with their names (plus city / area /
 * client name for the Cmd-K palette), ordered by pin order. Used by the
 * Launchpad "My Sites" panel and the Cmd-K "Pinned" group. Drops any IDs that
 * no longer exist (e.g. the user pinned a detachment that was later deleted)
 * and keeps sites with no client (client_name null).
 *
 * THROWS if either read fails — unlike getPinnedDetachmentIds(), a failure
 * must not look like "no pins". Callers decide how to degrade.
 */
// authz-ok: self-scoped — resolves names only for the caller's own pinned ids read .eq('user_id', user.id).
export async function getPinnedDetachments(): Promise<PinnedSite[]> {
  const user = await getAuthUser()
  if (!user) return []
  const supabase = await createClient()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: prefs, error: prefsError } = await (supabase as any)
    .from('dashboard_user_prefs')
    .select('pinned_detachments')
    .eq('user_id', user.id)
    .maybeSingle()
  if (prefsError) throw new Error('Failed to read pinned sites.')
  const ids = (prefs?.pinned_detachments ?? []) as string[]
  if (ids.length === 0) return []
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data, error } = await (supabase as any)
    .from('detachments')
    .select('id, name, city, area, clients(name)')
    .in('id', ids)
  if (error) throw new Error('Failed to read pinned sites.')
  const byId = new Map<string, PinnedSite>()
  for (const row of (data ?? []) as PinnedSiteRow[]) {
    if (!row.name) continue
    const client = Array.isArray(row.clients) ? row.clients[0] : row.clients
    byId.set(row.id, {
      id: row.id,
      name: row.name,
      city: row.city ?? null,
      area: row.area ?? null,
      client_name: client?.name ?? null,
    })
  }
  // Preserve pin order, drop any that no longer exist
  return ids.flatMap((id) => {
    const site = byId.get(id)
    return site ? [site] : []
  })
}

// authz-ok: self-scoped — the RPCs only touch the row keyed by auth.uid() (RLS dashboard_user_prefs_self_all).
export async function pinDetachment(
  id: string,
): Promise<{ ok: true; pinned: string[] } | { error: string }> {
  return writePin(id, 'pin')
}

// authz-ok: self-scoped — the RPCs only touch the row keyed by auth.uid() (RLS dashboard_user_prefs_self_all).
export async function unpinDetachment(
  id: string,
): Promise<{ ok: true; pinned: string[] } | { error: string }> {
  return writePin(id, 'unpin')
}

/**
 * One atomic statement per click (supabase/migrations/20261009170000_pin_detachment_atomic.sql):
 * a read-modify-write here let a double click, two tabs, or the page star and
 * the palette overwrite each other — a removed pin came back, a new one
 * vanished, the cap could be overshot. The RPC returns the array as it is
 * after the write; pin returns NULL when the cap refused it.
 */
async function writePin(
  id: string,
  op: 'pin' | 'unpin',
): Promise<{ ok: true; pinned: string[] } | { error: string }> {
  if (!id || typeof id !== 'string' || !UUID_RE.test(id)) return { error: 'Invalid detachment id.' }
  const failed = op === 'pin' ? 'Failed to pin.' : 'Failed to unpin.'

  const supabase = await createClient()
  const {
    data: { user },
  } = await supabase.auth.getUser()
  if (!user) return { error: 'Not signed in.' }

  // Self-scoped pin write, one click per site. Capped so a runaway client
  // cannot rewrite the pinned_detachments array in a loop.
  const limit = await gate('dashboard_pref_write', `user:${user.id}`, {
    userId: user.id, resourceType: 'dashboard_user_prefs', resourceId: id,
  })
  if (!limit.allowed) return { error: rateLimitError(limit, 'dashboard_pref_write').message }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data, error } = await (supabase as any).rpc(
    op === 'pin' ? 'pin_detachment' : 'unpin_detachment',
    { p_detachment_id: id },
  )
  if (error) return { error: failed }
  if (data == null) {
    return op === 'pin'
      ? { error: `You can pin up to ${MAX_PINNED} sites. Unpin one first.` }
      : { error: failed }
  }
  return { ok: true, pinned: data as string[] }
}
