/**
 * A move within a pool (a main and its live sub-detachments) is internal: the pool's capacity is unchanged
 * (spec §6.2, Transfers). So every member of the target's pool — the target itself included — is dropped from
 * the transfer candidates. Bench guards (null detachment) are kept.
 */
export function excludePoolMates<T extends { detachment_id: string | null }>(
  employees: readonly T[],
  poolMemberIds: readonly string[],
): T[] {
  const members = new Set(poolMemberIds)
  return employees.filter((e) => e.detachment_id === null || !members.has(e.detachment_id))
}
