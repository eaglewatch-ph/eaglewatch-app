// lib/account-links/multi-login.ts
//
// Pure helpers for the Account Link Management feature. An employee can have
// one primary login (employees.user_id) plus N alias logins
// (employees.linked_user_ids[]) — all the same physical person. These helpers
// resolve/group/count those, and diff link-sets for audit logging. No I/O.

export type EmployeeLinks = {
  id: string
  user_id: string | null
  linked_user_ids: string[] | null
  guard_code: string | null
  full_name: string | null
  /** employees.status (raw key) and the employee's detachment name — shown beside the logins. */
  status?: string | null
  detachment_name?: string | null
}

/** Per-account metadata resolved from profiles + activity views. */
export type AccountMeta = {
  email: string | null
  fullName: string | null
  lastActivity: string | null
  lastSeen: string | null
  /** The login's own profiles.status (active / pending / inactive). */
  accountStatus?: string | null
}

export type ResolvedAccount = AccountMeta & {
  id: string
  isPrimary: boolean
  /** Never flagged unused: off because another login replaced it (an open employee_replaced_logins row), or off while those rows could not be read. */
  replaced?: boolean
}

export type MultiLoginEmployee = {
  employeeId: string
  guardCode: string | null
  fullName: string | null
  employeeStatus: string | null
  detachmentName: string | null
  accounts: ResolvedAccount[] // primary first, then aliases (most-recently-active first)
}

export type LinkSet = { primary: string | null; aliases: string[] }

/** Normalize an employee's links: de-dupe aliases and ensure the primary
 *  never also appears in the alias list. */
export function linkedAccountIds(emp: EmployeeLinks): LinkSet {
  const primary = emp.user_id ?? null
  const seen = new Set<string>()
  if (primary) seen.add(primary)
  const aliases: string[] = []
  for (const a of emp.linked_user_ids ?? []) {
    if (!a || seen.has(a)) continue
    seen.add(a)
    aliases.push(a)
  }
  return { primary, aliases }
}

/**
 * Which linked logins are off on purpose, so nothing suggests removing them or turning them back on (#603).
 * `markers` = the open employee_replaced_logins rows; null = they could not be read, so any login that is off may be a replaced one.
 */
export function replacedLoginCheck(markers: { employee_id: string; account_id: string }[] | null) {
  const pairs = markers && new Set(markers.map((m) => `${m.employee_id}:${m.account_id}`))
  return (employeeId: string, accountId: string, accountStatus: string | null | undefined): boolean =>
    pairs ? pairs.has(`${employeeId}:${accountId}`) : accountStatus === 'inactive'
}

/** Count employees whose linked accounts resolve to >=2 real profiles. */
export function countMultiLoginEmployees(employees: EmployeeLinks[], realIds: Set<string>): number {
  let count = 0
  for (const e of employees) {
    const { primary, aliases } = linkedAccountIds(e)
    const real = [primary, ...aliases].filter((x): x is string => !!x && realIds.has(x))
    if (new Set(real).size >= 2) count++
  }
  return count
}

/** Group employees that have >=2 resolvable logins. `resolve` returns null for
 *  an id with no real profile row (those ids are dropped). */
export function groupMultiLoginEmployees(
  employees: EmployeeLinks[],
  resolve: (id: string) => AccountMeta | null,
): MultiLoginEmployee[] {
  const out: MultiLoginEmployee[] = []
  for (const e of employees) {
    const { primary, aliases } = linkedAccountIds(e)

    const primaryMeta = primary ? resolve(primary) : null
    const resolvedPrimary: ResolvedAccount | null =
      primary && primaryMeta ? { id: primary, isPrimary: true, ...primaryMeta } : null

    const resolvedAliases: ResolvedAccount[] = aliases
      .map((id) => {
        const m = resolve(id)
        return m ? ({ id, isPrimary: false, ...m } as ResolvedAccount) : null
      })
      .filter((x): x is ResolvedAccount => x !== null)
      .sort((a, b) => activityRank(b.lastActivity) - activityRank(a.lastActivity))

    const accounts = [...(resolvedPrimary ? [resolvedPrimary] : []), ...resolvedAliases]
    if (accounts.length >= 2) {
      out.push({
        employeeId: e.id,
        guardCode: e.guard_code,
        fullName: e.full_name,
        employeeStatus: e.status ?? null,
        detachmentName: e.detachment_name ?? null,
        accounts,
      })
    }
  }
  return out
}

/** Diff two link-sets for audit logging. */
export function diffLinkSets(before: LinkSet, after: LinkSet): {
  added: string[]
  removed: string[]
  primaryChanged: boolean
} {
  const setOf = (s: LinkSet) => new Set([s.primary, ...s.aliases].filter((x): x is string => !!x))
  const b = setOf(before)
  const a = setOf(after)
  const added = [...a].filter((x) => !b.has(x))
  const removed = [...b].filter((x) => !a.has(x))
  return { added, removed, primaryChanged: before.primary !== after.primary }
}

function activityRank(iso: string | null): number {
  if (!iso) return -Infinity
  const t = Date.parse(iso)
  return Number.isNaN(t) ? -Infinity : t
}

/** A login not used for this many days counts as unused. */
export const UNUSED_LOGIN_DAYS = 90

export type LoginSuggestion = {
  /** The login to keep; null when no login is active, so there is nothing to recommend. */
  keepId: string | null
  /** Other logins that were never used, or not used in `UNUSED_LOGIN_DAYS`+ days. */
  unusedIds: string[]
}

// A login's last sign of life: the newer of its last meaningful action and its last app visit.
function loginActivity(a: ResolvedAccount): number | null {
  const t = Math.max(activityRank(a.lastActivity), activityRank(a.lastSeen))
  return t === -Infinity ? null : t
}

// Only an active login can be the one to keep (a missing status counts as active).
function isUsable(a: ResolvedAccount): boolean {
  return !a.accountStatus || a.accountStatus === 'active'
}

/**
 * Which login of one person to keep, and which others look unused.
 * Keep = the most recently active login among the active ones; a tie, or no activity at
 * all, keeps the active primary (else the first active login). Every other login that has never
 * been active (or not in `UNUSED_LOGIN_DAYS`+ days) is flagged; a non-keeper used within that
 * window is left alone (two phones in use is fine), and so is one marked `replaced`. When no login is active there is no
 * usable keeper: keepId is null and nothing is flagged.
 * Pure: `now` (ms epoch) is passed in.
 */
export function suggestLoginToKeep(accounts: ResolvedAccount[], now: number): LoginSuggestion {
  const usable = accounts.filter(isUsable)
  if (usable.length === 0) return { keepId: null, unusedIds: [] }
  const primary = usable.find((a) => a.isPrimary) ?? usable[0]
  let best: ResolvedAccount | null = null
  let bestT = -Infinity
  let tied = false
  for (const a of usable) {
    const t = loginActivity(a)
    if (t === null) continue
    if (t > bestT) { best = a; bestT = t; tied = false }
    else if (t === bestT) tied = true
  }
  const keep = best && !tied ? best : primary
  const cutoff = now - UNUSED_LOGIN_DAYS * 86_400_000
  const unusedIds = accounts
    .filter((a) => a.id !== keep.id && !a.replaced)
    .filter((a) => {
      const t = loginActivity(a)
      return t === null || t <= cutoff
    })
    .map((a) => a.id)
  return { keepId: keep.id, unusedIds }
}
