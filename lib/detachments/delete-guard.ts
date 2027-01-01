// Pure helpers for the detachment hard-delete guard: the block-vs-allow
// decision plus how blocked dependents are summarized for the user. Kept free
// of server/client-only deps so the server action (`deleteDetachment`) and the
// row UI (`DetachmentRowActions`) share one source of truth — and so the
// decision is unit-testable without a DB or a browser.

export type DeleteBlocker = { table: string; count: number }

/**
 * Friendly names for the child tables reported by `detachment_dependents`, so a
 * blocked-delete message reads "3 assigned guards, 6 guard movements" instead of
 * raw table names. Tables not listed here fall back to a prettified slug and are
 * ranked below the curated (human-meaningful) ones.
 */
export const DEPENDENT_LABELS: Record<string, string> = {
  employees: 'assigned guards',
  guard_movement_reports: 'guard movements',
  dtr_entries: 'DTR entries',
  guard_soundoffs: 'sound-offs',
  idof_entries: 'IDOF lines',
  dar_entries: 'DAR entries',
  guard_requests: 'guard requests',
  ias_records: 'IAS records',
  awol_cases: 'AWOL cases',
  detachment_supervisors: 'supervisor links',
  // The last post of a supervisor who left: real history, so it blocks a hard delete like the rest.
  supervisor_exit_snapshots: 'departed supervisor records',
  supervisor_position_history: 'supervisor position history',
  promotion_order_sites: 'promotion orders',
  promotion_order_waivers: 'promotion order notes',
  inspection_submissions: 'inspections',
  sa_inspections_sp: 'SA inspections',
  biometric_scans: 'biometric scans',
  augmentation_reports: 'augmentation reports',
  employee_offenses: 'offense records',
  // A claim row is the dedupe record for "Ask SAs to confirm this post" (max 2 per store: day + night). Like every other
  // FK child it blocks a hard delete (the FK is ON DELETE CASCADE, but the guard counts every child); retire the store instead.
  dq_notify_claims: 'SA confirmation requests',
  // Self-FK detachments.parent_detachment_id (ON DELETE RESTRICT): a main detachment with subs can't be deleted.
  detachments: 'sub-detachments',
}

export function dependentLabel(table: string): string {
  return DEPENDENT_LABELS[table] ?? table.replace(/_/g, ' ')
}

/**
 * Pure ledger tables whose rows reference detachments(id) with ON DELETE CASCADE and hold nothing but an admin's
 * "not a pair" / "not a duplicate" review of the store. `detachment_dependents` counts every single-hop FK child
 * regardless of its ON DELETE action, so without this carve-out ONE dismissal (two FK columns) would make either store
 * undeletable forever — and once the pair stops being suggested (a rename) the row is orphaned and unreachable from
 * the UI. The FK cascade removes these rows with the detachment, so they are not "operational records". Add a table
 * here only if it is a pure ledger of that kind; anything carrying real history must keep blocking.
 */
export const CASCADE_LEDGER_TABLES: readonly string[] = [
  'detachment_grouping_dismissals',
  'detachment_duplicate_dismissals',
]

/** The blockers that matter for a hard delete: `detachment_dependents` output minus the cascade-only ledgers. */
export function withoutCascadeLedgers(blockers: DeleteBlocker[]): DeleteBlocker[] {
  return blockers.filter((b) => !CASCADE_LEDGER_TABLES.includes(b.table))
}

/**
 * The core block-vs-allow decision: a detachment may be hard-deleted only when
 * it has zero dependent rows anywhere. Any dependent → block (retire via
 * status='terminated' instead, which keeps the history).
 */
export function shouldBlockDelete(blockers: DeleteBlocker[]): boolean {
  return blockers.length > 0
}

export type MergedBlocker = { label: string; count: number; known: boolean }

/**
 * Rank blockers for display, merged by their rendered label so a table with two
 * FK columns to detachments (e.g. `guard_movement_reports.detachment_id` +
 * `.prior_detachment_id`, both "guard movements") counts once with a summed
 * total. Human-meaningful record types (guards, movements, DAR…) rank ahead of
 * system-generated snapshots, then by descending count. Pure — returns a new
 * array.
 */
export function rankBlockers(blockers: DeleteBlocker[]): MergedBlocker[] {
  const byLabel = new Map<string, MergedBlocker>()
  for (const b of blockers) {
    const label = dependentLabel(b.table)
    const known = b.table in DEPENDENT_LABELS
    const cur = byLabel.get(label)
    if (cur) {
      cur.count += b.count
      cur.known = cur.known || known
    } else {
      byLabel.set(label, { label, count: b.count, known })
    }
  }
  return [...byLabel.values()].sort((a, b) => {
    const known = Number(b.known) - Number(a.known)
    return known !== 0 ? known : b.count - a.count
  })
}

/**
 * One-line summary of the top blockers, e.g. "9 guard movements, 3 assigned
 * guards, +2 more". Merged by label, ranked, counts localized, with an overflow
 * tail beyond `max` categories.
 */
export function summarizeBlockers(blockers: DeleteBlocker[], max = 3): string {
  const ranked = rankBlockers(blockers)
  const top = ranked
    .slice(0, max)
    .map((b) => `${b.count.toLocaleString()} ${b.label}`)
    .join(', ')
  const more = ranked.length > max ? `, +${ranked.length - max} more` : ''
  return `${top}${more}`
}
