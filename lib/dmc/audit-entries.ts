// lib/dmc/audit-entries.ts
//
// Shape audit_log rows for the DMC work-surface drawer. audit_log has actor_id / actor_email / actor_role and NO
// actor_name column (selecting it failed with 42703), so the drawer's "actor_name" is the recorded actor_email — the
// same display the DAR audit drawer uses (manhour/dar/dar-dashboard-actions.ts).

// The caller keeps the select string literal (scripts/check-postgrest-embeds.mjs probes only literal selects):
//   .select('id, action, created_at, actor_email, metadata')

export type DmcAuditRow = {
  id: string
  action: string
  created_at: string
  actor_email: string | null
  metadata: Record<string, unknown> | null
}

export type DmcAuditEntry = {
  id: string
  action: string
  created_at: string
  actor_name: string | null
  metadata: Record<string, unknown> | null
}

export function toDmcAuditEntries(rows: readonly DmcAuditRow[] | null | undefined): DmcAuditEntry[] {
  return (rows ?? []).map((r) => ({
    id: r.id,
    action: r.action,
    created_at: r.created_at,
    actor_name: r.actor_email?.trim() || null,
    metadata: r.metadata,
  }))
}
