'use server'

// Server actions for server-backed Saved Views. Governance model:
//  - Personal CRUD + per-user default → authenticated client (RLS allows
//    own-personal rows only).
//  - Shared create + shared edit/delete + team-default → service-role client,
//    after gating in the action (regular admins lack 'admin' in roles, so an
//    RLS role predicate would wrongly lock them out; gate in the action).

import { createClient } from '@/lib/supabase/server'
import { createAdminClient, hasAdminClient } from '@/lib/supabase/admin'
import { requireAdmin } from '@/lib/auth'
import { getAdminUserId } from '@/lib/dashboard/auth'
import { getAdminAccess } from '@/lib/admin-rbac/access'
import { getOrCreatePrefs } from '@/lib/dashboard/user-prefs'
import type { SavedView, SavedViewScope, SavedViewsPayload } from './types'

type Result<T = undefined> = { ok: true; data?: T } | { error: string }

const SELECT_COLS = 'id, page_key, name, query, scope, owner_id, is_team_default'

async function canManageShared(): Promise<boolean> {
  const access = await getAdminAccess()
  return !!access && (access.isSuperAdmin || access.isDepartmentManager)
}

function adminOrThrow() {
  if (!hasAdminClient()) {
    throw new Error('Shared views need the service-role key, which is not configured.')
  }
  return createAdminClient()
}

/** Everything the popover needs for one page, in a single round-trip. */
export async function listSavedViews(pageKey: string): Promise<SavedViewsPayload> {
  await requireAdmin()
  const userId = await getAdminUserId()
  const supabase = await createClient()

  const { data: rows } = await (supabase as any)
    .from('saved_views')
    .select(SELECT_COLS)
    .eq('page_key', pageKey)
    .order('name')
  const all = (rows ?? []) as SavedView[]

  const prefs = await getOrCreatePrefs(userId)
  const personalDefaultId =
    ((prefs as any).default_view_ids?.[pageKey] as string | undefined) ?? null

  return {
    personal: all.filter((v) => v.scope === 'personal' && v.owner_id === userId),
    shared: all.filter((v) => v.scope === 'shared'),
    teamDefaultId: all.find((v) => v.is_team_default)?.id ?? null,
    personalDefaultId,
    canManageShared: await canManageShared(),
  }
}

export async function createSavedView(args: {
  pageKey: string
  name: string
  query: string
  scope: SavedViewScope
}): Promise<Result<{ id: string }>> {
  await requireAdmin()
  const userId = await getAdminUserId()
  const name = args.name.trim()
  if (!name) return { error: 'Name is required.' }
  if (!args.query) return { error: 'Apply a filter before saving a view.' }

  // Shared creation is allowed for any admin, but writes a row the caller
  // "can't reach" under own-personal RLS → use the service-role client.
  const db = args.scope === 'shared' ? adminOrThrow() : await createClient()

  // Replace a same-name view of the same scope owned by this user instead of
  // duplicating (mirrors the old localStorage behavior).
  const { data: existing } = await (db as any)
    .from('saved_views')
    .select('id')
    .eq('page_key', args.pageKey)
    .eq('scope', args.scope)
    .eq('owner_id', userId)
    .ilike('name', name)
    .maybeSingle()

  if (existing?.id) {
    const { error } = await (db as any)
      .from('saved_views')
      .update({ query: args.query, name, updated_at: new Date().toISOString() })
      .eq('id', existing.id)
    if (error) return { error: error.message }
    return { ok: true, data: { id: existing.id as string } }
  }

  const { data, error } = await (db as any)
    .from('saved_views')
    .insert({ page_key: args.pageKey, name, query: args.query, scope: args.scope, owner_id: userId })
    .select('id')
    .single()
  if (error) return { error: error.message }
  return { ok: true, data: { id: data.id as string } }
}

export async function deleteSavedView(id: string): Promise<Result> {
  await requireAdmin()
  const userId = await getAdminUserId()
  const probe = await probeView(id)
  if (!probe) return { error: 'View not found.' }
  const db = await dbForWrite(probe.scope, probe.owner_id, userId)
  if ('error' in db) return db

  const { error } = await (db.client as any).from('saved_views').delete().eq('id', id)
  if (error) return { error: error.message }
  return { ok: true }
}

export async function setTeamDefault(args: {
  pageKey: string
  viewId: string | null
}): Promise<Result> {
  await requireAdmin()
  if (!(await canManageShared())) {
    return { error: 'Only a super admin or department manager can set the team default.' }
  }
  const admin = adminOrThrow()

  // Clear the existing team default for this page first (partial unique index).
  const { error: clearErr } = await (admin as any)
    .from('saved_views')
    .update({ is_team_default: false, updated_at: new Date().toISOString() })
    .eq('page_key', args.pageKey)
    .eq('is_team_default', true)
  if (clearErr) return { error: clearErr.message }

  if (args.viewId === null) return { ok: true }

  // Only a SHARED view on this page may become the team default.
  const { data: target } = await (admin as any)
    .from('saved_views')
    .select('id, scope, page_key')
    .eq('id', args.viewId)
    .maybeSingle()
  if (!target || target.scope !== 'shared' || target.page_key !== args.pageKey) {
    return { error: 'Team default must be a shared view on this page.' }
  }

  const { error } = await (admin as any)
    .from('saved_views')
    .update({ is_team_default: true, updated_at: new Date().toISOString() })
    .eq('id', args.viewId)
  if (error) return { error: error.message }
  return { ok: true }
}

export async function setPersonalDefault(args: {
  pageKey: string
  viewId: string | null
}): Promise<Result> {
  await requireAdmin()
  const userId = await getAdminUserId()
  const supabase = await createClient()

  if (args.viewId !== null) {
    // Must be a view the caller can actually see (own personal or any shared).
    const { data: visible } = await (supabase as any)
      .from('saved_views')
      .select('id')
      .eq('id', args.viewId)
      .eq('page_key', args.pageKey)
      .maybeSingle()
    if (!visible) return { error: 'View not found.' }
  }

  const prefs = await getOrCreatePrefs(userId)
  const next = { ...((prefs as any).default_view_ids ?? {}) } as Record<string, string>
  if (args.viewId === null) delete next[args.pageKey]
  else next[args.pageKey] = args.viewId

  const { error } = await (supabase as any)
    .from('dashboard_user_prefs')
    .update({ default_view_ids: next, updated_at: new Date().toISOString() })
    .eq('user_id', userId)
  if (error) return { error: error.message }
  return { ok: true }
}

// --- helpers ---

async function probeView(id: string): Promise<{ scope: string; owner_id: string } | null> {
  // Read via service-role so we can see shared rows owned by others (for the
  // governance decision); the actual write client is chosen afterwards.
  const admin = adminOrThrow()
  const { data } = await (admin as any)
    .from('saved_views')
    .select('scope, owner_id')
    .eq('id', id)
    .maybeSingle()
  return data ? { scope: data.scope as string, owner_id: data.owner_id as string } : null
}

async function dbForWrite(
  scope: string,
  ownerId: string,
  userId: string,
): Promise<{ client: unknown } | { error: string }> {
  if (scope === 'personal') {
    if (ownerId !== userId) return { error: 'You can only edit your own personal views.' }
    return { client: await createClient() }
  }
  // shared
  if (!(await canManageShared())) {
    return { error: 'Only a super admin or department manager can edit or delete a shared view.' }
  }
  return { client: adminOrThrow() }
}
