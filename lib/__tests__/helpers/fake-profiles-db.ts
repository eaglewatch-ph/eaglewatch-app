// A tiny in-memory stand-in for the supabase client, just faithful enough about
// `profiles.roles` (a text[]) that an admin-pool lookup's OBSERVABLE result
// depends on which array operator it used:
//   .contains('roles', X)  -> rows whose roles include EVERY value of X  (@>)
//   .overlaps('roles', X)  -> rows whose roles include ANY value of X    (&&)
// so a super_admin whose roles lack the injected 'admin' role is returned by an
// overlaps-the-tier lookup and missed by a literal-['admin'] contains one.
// Every other table is an empty, chainable no-op; `insert` payloads are kept.

export type FakeProfile = { id: string; roles: string[]; [k: string]: unknown }
export type BuilderCall = [method: string, ...args: unknown[]]

export function createFakeProfilesDb(
  profiles: FakeProfile[],
  tables: Record<string, unknown[]> = {},
) {
  const profileCalls: BuilderCall[][] = []
  const tableCalls: Record<string, BuilderCall[][]> = {}
  const inserts: Record<string, unknown[]> = {}

  function from(table: string) {
    const calls: BuilderCall[] = []
    if (table === 'profiles') profileCalls.push(calls)
    ;(tableCalls[table] ??= []).push(calls)
    let rows: unknown[] = table === 'profiles' ? profiles : tables[table] ?? []
    let single = false
    const chain: any = new Proxy({}, {
      get: (_, prop) => {
        if (prop === 'then') {
          const data = single ? rows[0] ?? null : rows
          return (res: (v: unknown) => unknown) =>
            res({ data, error: null, count: Array.isArray(data) ? data.length : 0, status: 200 })
        }
        return (...args: unknown[]) => {
          const method = String(prop)
          calls.push([method, ...args])
          if (table === 'profiles') {
            const [col, vals] = args as [string, unknown[]]
            const rec = rows as FakeProfile[]
            if (method === 'contains') rows = rec.filter((r) => (vals as string[]).every((v) => (r[col] as string[]).includes(v)))
            else if (method === 'overlaps') rows = rec.filter((r) => (vals as string[]).some((v) => (r[col] as string[]).includes(v)))
            else if (method === 'in') rows = rec.filter((r) => (vals as unknown[]).includes(r[col]))
            else if (method === 'eq') rows = rec.filter((r) => r[col] === args[1])
          }
          if (method === 'insert') (inserts[table] ??= []).push(...(Array.isArray(args[0]) ? args[0] : [args[0]]))
          if (method === 'single' || method === 'maybeSingle') single = true
          return chain
        }
      },
    })
    return chain
  }

  return {
    client: { from },
    /** One entry per `from('profiles')` call: the builder methods chained on it. */
    profileCalls,
    /** Same as profileCalls, for any table (one entry per `from(table)` call). */
    tableCalls,
    inserts,
    /** Every profiles lookup that filtered `roles` with the given method. */
    rolesFilterArgs(method: 'contains' | 'overlaps'): unknown[][] {
      return profileCalls
        .flat()
        .filter((c) => c[0] === method && c[1] === 'roles')
        .map((c) => c[2] as unknown[])
    },
  }
}

/** The exact tier a lookup must pass, sorted for order-independent comparison. */
export const TIER_SORTED = ['admin', 'department_manager', 'super_admin']
export const sortedCopy = (a: unknown[]) => [...(a as string[])].sort()

/** Depth-first search of a React element tree (a server component's return
 *  value, before rendering) for the first element satisfying `match`. */
export function findElement(node: unknown, match: (el: { type: unknown; props: any }) => boolean): { type: unknown; props: any } | null {
  if (!node || typeof node !== 'object') return null
  if (Array.isArray(node)) {
    for (const n of node) {
      const hit = findElement(n, match)
      if (hit) return hit
    }
    return null
  }
  const el = node as { type?: unknown; props?: any }
  if (el.props === undefined) return null
  if (match(el as { type: unknown; props: any })) return el as { type: unknown; props: any }
  return findElement(el.props.children, match)
}
