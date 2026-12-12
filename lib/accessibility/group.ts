// Pure guard-centric grouping for accessibility compliance. A guard can own
// several login accounts (employees.user_id + linked_user_ids); compliance is
// per guard, so admin surfaces group profiles by their linked employee before
// counting or listing them. No server deps — unit-tested + safe for any bundle.

/** One employee's account linkage: which profiles belong to it and which is primary. */
export type GroupLink = { employeeId: string; primaryUserId: string | null }

/** Group key for a profile: the linked employee id, or the profile's own id
 *  when the account isn't part of a multi-account employee. */
export function groupKeyFor(userId: string, links: Map<string, GroupLink>): string {
  return links.get(userId)?.employeeId ?? `profile:${userId}`
}

/** Bucket profiles into guard groups (insertion order preserved). */
export function groupProfilesByGuard<P extends { id: string }>(
  profiles: P[], links: Map<string, GroupLink>,
): Map<string, P[]> {
  const m = new Map<string, P[]>()
  for (const p of profiles) {
    const key = groupKeyFor(p.id, links)
    const list = m.get(key)
    if (list) list.push(p)
    else m.set(key, [p])
  }
  return m
}

/** Bucket profiles by the roster guard that OWNS each login (resolveLoginOwners): the same rule the By detachment table classifies by. A
 *  login with no roster owner keeps the links grouping (its linked employee, else itself), so it still lands in an "unlinked" row. */
export function groupProfilesByOwner<P extends { id: string }>(
  profiles: P[], owners: Map<string, string>, links: Map<string, GroupLink>,
): Map<string, P[]> {
  const m = new Map<string, P[]>()
  for (const p of profiles) {
    const owner = owners.get(p.id)
    const key = owner ? `owner:${owner}` : groupKeyFor(p.id, links)
    const list = m.get(key)
    if (list) list.push(p)
    else m.set(key, [p])
  }
  return m
}

/** The account to show/act on for a group: the employee's primary user_id
 *  account when present, else the first member. */
export function pickRepresentative<P extends { id: string }>(
  group: P[], primaryUserId: string | null | undefined,
): P {
  return group.find((p) => p.id === primaryUserId) ?? group[0]
}

/** Newest stamp across a group's accounts (null = no account ever filed). */
export function groupMaxStamp(
  group: Array<{ last_accessibility_at: string | null }>,
): string | null {
  let max: string | null = null
  for (const p of group) {
    const v = p.last_accessibility_at
    if (v && (!max || v > max)) max = v
  }
  return max
}

/** Distinct guard count for a set of profile ids. */
export function countGuardGroups(profileIds: string[], links: Map<string, GroupLink>): number {
  const keys = new Set<string>()
  for (const id of profileIds) keys.add(groupKeyFor(id, links))
  return keys.size
}
