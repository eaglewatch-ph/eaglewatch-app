/* eslint-disable @typescript-eslint/no-explicit-any */
// lib/movements/guard-search.ts
//
// Reusable server-side guard name/code search against any view that exposes
// `guard_full_name` (a text column) and `guard_id` (the employee uuid) — today
// that's `v_guard_movement_queue`. Extracted from lib/movements/records-query.ts
// so the Guard Movement QUEUE tab can run the SAME search server-side (before
// `.range()`), instead of the old in-memory `applyQ` that only searched the
// current page's rows and left the section counts wrong.
//
// The hybrid split (per token comment in records-query.ts): NAME matches filter
// the view column directly (uncapped ilike — common surnames match 100+ rows,
// which would overflow a pre-resolved `.in()` list), while GUARD-CODE matches
// are pre-resolved from `employees.guard_code` to a small id set (codes are
// near-unique). Each token becomes one `.or()` on the main query; repeated
// `.or()` calls AND together, so every token must hit name OR code.
//
// Pattern precedent: lib/detachment-search.ts, lib/uir/queue-filters.ts.
// Server-only — never import from a client component (pulls lib/supabase/server
// via the caller). Tokens from tokenizeEmployeeSearch are %/_-escaped and
// comma/paren-free, so they're safe to embed in PostgREST `.or()` syntax.

import { tokenizeEmployeeSearch } from '@/lib/employee-search-tokens'

/** Resolved search state: the parsed tokens plus, per token, the guard ids
 *  whose `guard_code` matched (near-unique → tiny sets, capped). */
export type GuardSearch = {
  tokens: string[]
  /** codeIds[i] = employee ids whose guard_code matched tokens[i] (≤ CODE_CAP). */
  codeIds: string[][]
}

// Codes are near-unique; the cap only bounds pathological inputs (a bare digit
// matching thousands of codes would overflow the `.in()` URL otherwise).
const CODE_CAP = 50

/** Resolve the guard-code id sets for a raw query string. Async (one small
 *  `employees` lookup per token) — run ONCE per request, then feed the result
 *  to `applyGuardSearch` on every (per-status) query that needs it.
 *
 *  FAILS CLOSED: a lookup that returns an error (supabase-js resolves errors,
 *  including a lost network reply as `{ error, status: 0 }`) throws
 *  `Error('Guard search failed')`. Treating it as "no codes matched" would
 *  silently narrow a name-only search — or, worse for a bulk resolver, change
 *  which rows a "select all matching" acts on. Every caller must catch it and
 *  show a load error / fail closed; never fall back to "no filter". */
export async function resolveGuardSearch(
  supabase: any,
  q: string | null | undefined,
): Promise<GuardSearch> {
  const tokens = q ? tokenizeEmployeeSearch(q) : []
  const codeIds = await Promise.all(
    tokens.map(async (t) => {
      const { data, error } = await supabase
        .from('employees')
        .select('id')
        .ilike('guard_code', `%${t}%`)
        .limit(CODE_CAP)
      if (error) {
        console.error('[guard-search] guard code lookup failed', { code: error.code, error })
        throw new Error('Guard search failed')
      }
      return ((data ?? []) as Array<{ id: string }>).map((e) => e.id)
    }),
  )
  return { tokens, codeIds }
}

/** Apply the resolved per-token name-OR-code `.or()` filters to a PostgREST
 *  query builder against a view exposing `guard_full_name` + `guard_id`.
 *  Returns the chained builder. A search that matches nothing simply yields 0
 *  rows — no short-circuit needed. Pure given `search`; the only side effect is
 *  chaining `.or()` onto the passed builder (which PostgREST builders do
 *  immutably-ish via return value, so we reassign). */
export function applyGuardSearch(query: any, search: GuardSearch): any {
  search.tokens.forEach((t, i) => {
    const ids = search.codeIds[i]
    query = ids.length
      ? query.or(`guard_full_name.ilike.%${t}%,guard_id.in.(${ids.join(',')})`)
      : query.or(`guard_full_name.ilike.%${t}%`)
  })
  return query
}
