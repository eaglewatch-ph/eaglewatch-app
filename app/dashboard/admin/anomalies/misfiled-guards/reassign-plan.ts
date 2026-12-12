// Pure helpers for the misfiled-guards reassign action. No React / Supabase
// imports so the scoping + grouping logic is unit-testable and the server
// action stays thin.

/**
 * Intersect the client-submitted guard ids with the server-resolved eligible
 * set (guards still flagged as misfiled). Returns the kept ids (submitted
 * order, de-duplicated) and the dropped ids (stale row or a tampered request).
 * Security boundary: the action only ever applies to `eligible`.
 */
export function partitionEligible(
  submittedIds: string[],
  eligibleIds: Set<string>,
): { eligible: string[]; dropped: string[] } {
  const eligible: string[] = []
  const dropped: string[] = []
  const seen = new Set<string>()
  for (const id of submittedIds) {
    if (seen.has(id)) continue
    seen.add(id)
    if (eligibleIds.has(id)) eligible.push(id)
    else dropped.push(id)
  }
  return { eligible, dropped }
}

/**
 * Group eligible guard ids by their reassign TARGET (the store they actually
 * cover). Unlike the terminated-detachment tool (all → one admin-picked store),
 * every misfiled guard has their own known target, so the reassign fans out one
 * `bulk_apply_guard_movement` call per target group. Ids with no known target
 * are skipped (returned in `unresolved`). Insertion order of first-seen targets
 * is preserved for deterministic processing.
 */
export function groupByTarget(
  ids: string[],
  targetById: Map<string, string | null | undefined>,
): { groups: Map<string, string[]>; unresolved: string[] } {
  const groups = new Map<string, string[]>()
  const unresolved: string[] = []
  for (const id of ids) {
    const target = targetById.get(id)
    if (!target) {
      unresolved.push(id)
      continue
    }
    const bucket = groups.get(target)
    if (bucket) bucket.push(id)
    else groups.set(target, [id])
  }
  return { groups, unresolved }
}
