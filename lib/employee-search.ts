'use server'

import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { requireSaOrAdmin, requireSupervisorOrAdmin } from '@/lib/auth'
import { chunkIds } from '@/lib/supabase/chunked-in'
import { EMPLOYEE_INACTIVE_STATUSES, EMPLOYEE_TRAINING_ONLY_STATUSES } from '@/lib/employee-statuses'
import { tokenizeEmployeeSearch } from '@/lib/employee-search-tokens'
import { foldAccents } from '@/lib/text/unaccent'
import { isUuid } from '@/lib/uuid'
import { MAX_RECENT_GUARDS } from '@/lib/recent-guards'
import { getLastClosedDetachments } from '@/lib/episodes/effective-detachment'

export type EmployeeSearchResult = {
  id: string
  full_name: string
  position: string | null
  guard_code: string | null
  status: string | null
  photo_url: string | null
  detachment_id: string | null
  detachment_name: string | null
}

export type EmployeeSearchOpts = {
  // Match against status. Defaults to TRUE — excludes employees who are
  // dismissed / backout / resigned / awol_permanent / deceased (operationally
  // equivalent to terminated; see EMPLOYEE_INACTIVE_STATUSES below).
  // Pass false to include the full historical roster (master-list use-cases:
  // employee profile navigation, accounting, admin materials).
  activeOnly?: boolean
  // Whitelist override. When provided, only employees whose status is in
  // this list are returned, ignoring `activeOnly`. Use the named sets
  // exported below for forms that need narrower scoping than the default
  // (e.g., assignment forms should usually pass EMPLOYEE_ASSIGNABLE_STATUSES
  // so guards on leave / suspended / awol-unverified don't appear).
  statusIn?: readonly string[]
  // Hard cap on rows returned. The user types more characters to narrow;
  // we never load more than this in one round-trip.
  limit?: number
  // Restrict to specific employee_type values (e.g. ['sa', 'supervisor']).
  // Undefined = no filter.
  employeeTypes?: string[]
  // Leave out provisional placeholder rows (employees.is_placeholder), whose id can later be claimed for another person.
  excludePlaceholders?: boolean
  // Restrict to a single detachment (employees.detachment_id). Undefined = no filter.
  detachmentId?: string
  // Restrict to employees whose detachment belongs to this client (a guard with no detachment drops out).
  // Undefined = no filter.
  clientId?: string
  // Restrict to these employee ids (#3013: revalidating the picker's "Recently filed for" chips against the live filters). With ids and an empty
  // query the search is an id lookup under every other filter here; without ids an empty query returns nothing, as before.
  ids?: string[]
}

// Status whitelist / blacklist constants live in `lib/employee-statuses.ts`
// so client components can import them too (this file is `'use server'`).

const DEFAULT_LIMIT = 20

// Server-side search across employees. Two queries fire in parallel —
// one trigram-indexed substring match on full_name and one prefix match
// on guard_code — then results merge JS-side. Splitting these is what
// lets each query hit its own index instead of degenerating to a Seq Scan
// (which is what an `OR` over both sides forces the planner into).
//
// Backed by:
//   - idx_employees_full_name_trgm (GIN, gin_trgm_ops) — substring on name
//   - idx_employees_guard_code_pattern (btree, text_pattern_ops) — prefix on code
export async function searchEmployees(
  q: string,
  opts: EmployeeSearchOpts = {},
): Promise<EmployeeSearchResult[]> {
  // SA / admin: unscoped, as before. A supervisor-only user (guard + supervisor
  // roles) is let in too, but only over their own detachments: that is exactly
  // the slice the offline picker cache (fetchEmployeesForCache) already hands
  // them, so the online picker never shows a supervisor more than the saved
  // list does. A plain guard / anonymous caller is still refused.
  const scopeIds = await resolveSearchScope()
  if (scopeIds === null) return searchEmployeesIn(q, opts, null)

  // Narrow to the caller's own detachment when the picker asked for one; one
  // outside their scope is empty, never widened. Long lists are chunked (URL
  // length, CLAUDE.md) and the per-chunk results re-merged under the same cap.
  const ids = opts.detachmentId
    ? scopeIds.filter((id) => id === opts.detachmentId)
    : scopeIds
  if (ids.length === 0) return []
  const chunks = chunkIds(ids)
  if (chunks.length === 1) return searchEmployeesIn(q, opts, chunks[0])
  const limit = opts.limit ?? DEFAULT_LIMIT
  const parts = await Promise.all(chunks.map((c) => searchEmployeesIn(q, opts, c)))
  const seen = new Set<string>()
  return parts
    .flat()
    .filter((r) => (seen.has(r.id) ? false : (seen.add(r.id), true)))
    .sort((a, b) => a.full_name.localeCompare(b.full_name))
    .slice(0, limit)
}

// null = unscoped (SA / admin); otherwise the supervisor's own detachment ids.
// Only a "Forbidden" refusal from the SA/admin gate falls through to the
// supervisor gate — an anonymous caller's redirect, or any other failure, is
// rethrown untouched.
async function resolveSearchScope(): Promise<string[] | null> {
  try {
    await requireSaOrAdmin()
    return null
  } catch (e) {
    if (!(e instanceof Error) || !e.message.startsWith('Forbidden')) throw e
  }
  const access = await requireSupervisorOrAdmin()
  return access.isAdmin ? null : access.detachmentIds
}

// Row -> result mapping shared by the typed search and the id lookup.
async function toResults(rows: unknown[]): Promise<EmployeeSearchResult[]> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const results: EmployeeSearchResult[] = (rows as any[]).map((r) => ({
    id: r.id,
    full_name: r.full_name ?? '',
    position: r.position ?? null,
    guard_code: r.guard_code ?? null,
    status: r.status ?? null,
    photo_url: r.photo_url ?? null,
    detachment_id: r.detachment_id ?? null,
    detachment_name: r.detachments?.name ?? null,
  }))

  // Terminal employees have employees.detachment_id cleared (Bug ③ Option-2);
  // recover a DISPLAY label from their latest closed episode. detachment_id is
  // deliberately left null — consumers must not treat a past posting as a
  // current assignment (pickers/prefills key off detachment_id). Terminal rows
  // only appear on the activeOnly:false / terminal-statusIn paths, so this is
  // a no-op for the default operational pickers.
  const needsEpisodeDet = results.filter(
    (r) => !r.detachment_id && r.status && (EMPLOYEE_INACTIVE_STATUSES as readonly string[]).includes(r.status),
  )
  if (needsEpisodeDet.length > 0) {
    // Service role (the read rules of the episodes table name the admin tier): pass only ids the gated query returned.
    const lastDets = await getLastClosedDetachments(createAdminClient(), needsEpisodeDet.map((r) => r.id))
    for (const r of needsEpisodeDet) {
      const last = lastDets.get(r.id)
      if (last) r.detachment_name = last.detachmentName
    }
  }
  return results
}

async function searchEmployeesIn(
  q: string,
  opts: EmployeeSearchOpts,
  scopeIds: string[] | null,
): Promise<EmployeeSearchResult[]> {
  const trimmed = q.trim()
  // The id list is client input: keep only well-formed UUIDs (one malformed id fails the whole query) and no more than the picker's MRU size
  // (MAX_RECENT_GUARDS), so a direct call cannot send a URL-length .in().
  const lookupIds = (opts.ids ?? []).filter(isUuid).slice(0, MAX_RECENT_GUARDS)
  const idLookup = trimmed.length === 0 && lookupIds.length > 0
  if (trimmed.length < 2 && !idLookup) return []

  // Name tokens drive the name-index path; the code-index path keeps
  // the raw trimmed string (codes are single tokens — no spaces). If
  // the query is a rank prefix alone ("SG") tokens is empty and the
  // name path is skipped.
  const nameTokens = tokenizeEmployeeSearch(trimmed)
  const escapedCode = trimmed.replace(/[%_]/g, (m) => `\\${m}`)

  const supabase = await createClient()
  const limit = opts.limit ?? DEFAULT_LIMIT

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  function applyFilters(q: any) {
    // Training-only office/admin identities never appear in ANY picker (decision A).
    q = q.not('status', 'in', `(${EMPLOYEE_TRAINING_ONLY_STATUSES.join(',')})`)
    // statusIn whitelist takes precedence — narrower than the default
    // and used by assignment / back-to-duty / disciplinary forms.
    if (opts.statusIn && opts.statusIn.length > 0) {
      q = q.in('status', opts.statusIn as readonly string[])
    } else if (opts.activeOnly !== false) {
      q = q.not('status', 'in', `(${EMPLOYEE_INACTIVE_STATUSES.join(',')})`)
    }
    if (opts.employeeTypes && opts.employeeTypes.length > 0) {
      q = q.in('employee_type', opts.employeeTypes)
    }
    if (opts.excludePlaceholders) {
      q = q.eq('is_placeholder', false)
    }
    if (opts.detachmentId) {
      q = q.eq('detachment_id', opts.detachmentId)
    }
    if (opts.clientId) {
      // The first filter only empties the embedded store; the second drops the employee whose store is not of this client.
      q = q.eq('detachments.client_id', opts.clientId).not('detachments', 'is', null)
    }
    // wide-scope-ok: a supervisor's own detachments, chunked to <= 50 ids by searchEmployees
    if (scopeIds) q = q.in('detachment_id', scopeIds)
    return q
  }

  // #3013: an id lookup (the picker's recents) goes through the same filters and scope as a typed search, so a chip is offered only for an
  // employee the picker would also return for a typed query.
  if (idLookup) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data, error } = await applyFilters((supabase as any)
      .from('employees')
      .select('id, full_name, position, guard_code, status, photo_url, detachment_id, detachments!detachment_id(name)')
      .in('id', lookupIds)).limit(lookupIds.length)
    if (error) {
      console.error('[searchEmployees] id lookup failed', { error })
      return []
    }
    return toResults((data ?? []) as unknown[])
  }

  // Name path: AND each token via repeated .ilike(full_name_unaccent, ...) so
  // word order doesn't matter ("Zufono Digu" matches "Digu, Zufono C.") AND
  // accents don't ("[name removed]" matches "Kaledi, Vorati", and vice versa). Tokens
  // are diacritic-folded here to mirror the DB-side generated column; multiple
  // .ilike() calls AND at the PostgREST layer and hit
  // idx_employees_full_name_unaccent_trgm.
  function buildNamePath() {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let q: any = (supabase as any)
      .from('employees')
      .select('id, full_name, position, guard_code, status, photo_url, detachment_id, detachments!detachment_id(name)')
    for (const t of nameTokens) q = q.ilike('full_name_unaccent', `%${foldAccents(t)}%`)
    return applyFilters(q).order('full_name').limit(limit)
  }

  // Empty `nameRes` short-circuit: if the query has no name tokens
  // (e.g. user typed just "SG"), skip the round-trip — the name path
  // would return everything otherwise (no filter on full_name).
  const nameResPromise =
    nameTokens.length > 0
      ? buildNamePath()
      : Promise.resolve({ data: [] as unknown[] })

  // Previous-code path: exact match against any element in
  // employees.previous_guard_codes. Fires only when the input looks like
  // a code (numeric-ish, no spaces) — a guard who reapplied keeps showing
  // up when an SA/admin types the old code printed on a vendor ID badge,
  // legacy roster, or biometric export.  Uses idx_employees_previous_guard_codes_gin.
  const looksLikeCode = /^[A-Za-z0-9._-]+$/.test(trimmed)
  const prevCodeResPromise = looksLikeCode
    ? applyFilters(
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (supabase as any)
          .from('employees')
          .select('id, full_name, position, guard_code, status, photo_url, detachment_id, detachments!detachment_id(name)')
          // PostgREST array-contains: previous_guard_codes @> ARRAY[trimmed]
          .contains('previous_guard_codes', [trimmed]),
      )
        .order('full_name')
        .limit(limit)
    : Promise.resolve({ data: [] as unknown[] })

  const [nameRes, codeRes, prevCodeRes] = await Promise.all([
    nameResPromise,
    applyFilters(
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (supabase as any)
        .from('employees')
        .select('id, full_name, position, guard_code, status, photo_url, detachment_id, detachments!detachment_id(name)')
        .ilike('guard_code', `${escapedCode}%`),
    )
      .order('full_name')
      .limit(limit),
    prevCodeResPromise,
  ])

  // Merge: dedupe by id, name results first (the more common search), then
  // current-code, then previous-code (least common), and re-cap at the limit.
  const seen = new Set<string>()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const merged: any[] = []
  for (const row of [...(nameRes.data ?? []), ...(codeRes.data ?? []), ...(prevCodeRes.data ?? [])]) {
    if (seen.has(row.id)) continue
    seen.add(row.id)
    merged.push(row)
    if (merged.length >= limit) break
  }
  return toResults(merged)
}

// Single-employee resolution by id, used by pickers to render the
// initially-selected label without dragging the whole list down.
export async function getEmployeeById(id: string): Promise<EmployeeSearchResult | null> {
  if (!id) return null
  await requireSaOrAdmin()

  const supabase = await createClient()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data } = await (supabase as any)
    .from('employees')
    .select('id, full_name, position, guard_code, status, photo_url, detachment_id, detachments!detachment_id(name)')
    .eq('id', id)
    .maybeSingle()
  if (!data) return null
  const result: EmployeeSearchResult = {
    id: data.id,
    full_name: data.full_name ?? '',
    position: data.position ?? null,
    guard_code: data.guard_code ?? null,
    status: data.status ?? null,
    photo_url: data.photo_url ?? null,
    detachment_id: data.detachment_id ?? null,
    detachment_name: data.detachments?.name ?? null,
  }
  // Same episode fallback as searchEmployees — display label only.
  if (!result.detachment_id && result.status && (EMPLOYEE_INACTIVE_STATUSES as readonly string[]).includes(result.status)) {
    const lastDets = await getLastClosedDetachments(createAdminClient(), [result.id])
    const last = lastDets.get(result.id)
    if (last) result.detachment_name = last.detachmentName
  }
  return result
}
