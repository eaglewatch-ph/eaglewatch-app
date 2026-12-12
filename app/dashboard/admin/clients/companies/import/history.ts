import 'server-only'
import { createAdminClient, hasAdminClient } from '@/lib/supabase/admin'
import { AUDIT_ACTIONS } from '@/lib/audit-log'

// Recent Client ID imports for the import page (owner extra). NOT a 'use server' file: it is called from the server page
// after the page's own requireAdminSection('clients') gate. audit_log RLS lets only the owner read it, so the read is
// service-role (same pattern as data-completeness/history-actions.ts); it exposes counts and names only, never the
// recovery payload.

const HISTORY_LIMIT = 20

export type ClientIdImportHistoryRow = {
  at: string
  actorName: string
  companiesChanged: number
  groupsCreated: number
  importId: string | null
}

type AuditRow = { actor_id: string | null; actor_email: string | null; created_at: string; metadata: unknown }

function lengthOf(value: unknown): number {
  return Array.isArray(value) ? value.length : 0
}

/** The newest imports, or null when the history could not be read (no service role, or a read error). null is NOT
 *  "no imports yet": the page says it could not load the history instead. */
export async function loadClientIdImportHistory(): Promise<ClientIdImportHistoryRow[] | null> {
  if (!hasAdminClient()) {
    console.error('[client-ids import] history unavailable: no service role')
    return null
  }
  const admin = createAdminClient()
  const { data, error } = await (admin as any)
    .from('audit_log')
    .select('actor_id, actor_email, created_at, metadata')
    .eq('action', AUDIT_ACTIONS.client.ids_import)
    .order('created_at', { ascending: false })
    .limit(HISTORY_LIMIT)
  if (error) {
    console.error('[client-ids import] history read failed', { error })
    return null
  }
  const rows = (data ?? []) as AuditRow[]

  // One batch for the actor names (at most 20 rows, so well inside the .in() URL cap). A failed lookup only costs the
  // friendly name: the email fallback below still identifies the actor.
  const actorIds = [...new Set(rows.map((r) => r.actor_id).filter((id): id is string => !!id))]
  const nameById = new Map<string, string>()
  if (actorIds.length > 0) {
    const { data: profs, error: profError } = await (admin as any).from('profiles').select('id, full_name').in('id', actorIds)
    if (profError) console.error('[client-ids import] history actor lookup failed', { error: profError })
    for (const p of (profs ?? []) as Array<{ id: string; full_name: string | null }>) {
      if (p.id && p.full_name) nameById.set(p.id, p.full_name)
    }
  }

  return rows.map((r) => {
    const meta = r.metadata !== null && typeof r.metadata === 'object' ? (r.metadata as Record<string, unknown>) : {}
    return {
      at: r.created_at,
      actorName: (r.actor_id ? nameById.get(r.actor_id) : undefined) ?? r.actor_email ?? 'System',
      companiesChanged: lengthOf(meta.companies),
      groupsCreated: lengthOf(meta.createdGroups),
      importId: typeof meta.importId === 'string' ? meta.importId : null,
    }
  })
}
