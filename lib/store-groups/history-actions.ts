'use server'

import { createClient } from '@/lib/supabase/server'
import { getAdminAccess, canViewSection } from '@/lib/admin-rbac/access'
import { selectAllInChunks } from '@/lib/supabase/chunked-in'
import { groupHistoryRuns, HISTORY_ROW_CAP, type GroupHistoryRun, type GroupLogRow } from './history'

/** Read-only (VIEW axis): admins with master-lists view. RLS on the log admits active admins only. */
export async function loadGroupHistory(clientId: string): Promise<{ ok: true; runs: GroupHistoryRun[]; truncated: boolean } | { error: string }> {
  const access = await getAdminAccess()
  if (!access || !access.isAdmin || !canViewSection(access, 'master-lists')) return { error: 'Forbidden' }
  const supabase = await createClient()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data, error } = await (supabase as any)
    .from('store_group_renumber_log')
    .select('id, run_id, kind, detachment_id, old_detachment_id, old_group, new_group, old_name, new_name, trigger_source, actor, created_at')
    .eq('client_id', clientId)
    .not('kind', 'in', '(backup,backup_reliever)')
    .order('id', { ascending: false })
    .limit(HISTORY_ROW_CAP)
  if (error) return { error: 'Could not load group changes.' }
  const rows = (data ?? []) as GroupLogRow[]
  // Reaching the cap means older rows were cut off — and the oldest run we DO have may be partial.
  const truncated = rows.length === HISTORY_ROW_CAP
  const branchIds = [...new Set(rows.flatMap((r) => [r.detachment_id, r.old_detachment_id]).filter((x): x is string => !!x))]
  const actorIds = [...new Set(rows.map((r) => r.actor).filter((x): x is string => !!x))]
  try {
    const [branches, actors] = await Promise.all([
      selectAllInChunks<{ id: string; name: string }>(branchIds, (chunk) =>
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (supabase as any).from('detachments').select('id, name').in('id', chunk)),
      selectAllInChunks<{ id: string; full_name: string | null }>(actorIds, (chunk) =>
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (supabase as any).from('profiles').select('id, full_name').in('id', chunk)),
    ])
    const branchById = new Map(branches.map((b) => [b.id, b.name]))
    const actorById = new Map(actors.map((a) => [a.id, a.full_name ?? 'Someone']))
    const runs = groupHistoryRuns(rows, (id) => (id ? branchById.get(id) ?? 'a removed branch' : 'first branch'),
      (id) => (id ? actorById.get(id) ?? 'Someone' : 'System'))
    // Runs are newest first, so the last one is the (possibly partial) oldest: drop it when the
    // read was cut — unless it is the only run, where dropping it would show nothing at all.
    return { ok: true, runs: truncated && runs.length > 1 ? runs.slice(0, -1) : runs, truncated }
  } catch {
    // selectAllInChunks throws on a failed chunk; show the short error rather than a crash.
    return { error: 'Could not load group changes.' }
  }
}
