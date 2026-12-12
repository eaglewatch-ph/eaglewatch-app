'use server'

// People + site search for the supervisor / SA palette. searchEmployees / searchDetachments
// are unscoped (an SA would see everyone), so this is a separate, narrower read: the caller's
// OWN detachments only, resolved server-side from the session — the client supplies the query
// and nothing else, never a scope. Hrefs are built here too.

import { getMyActiveRoles } from '@/lib/auth'
import { requireSAScope, getAccessibleDetachmentIds } from '@/lib/dtr-scope'
import { EMPLOYEE_INACTIVE_STATUSES, EMPLOYEE_TRAINING_ONLY_STATUSES } from '@/lib/employee-statuses'
import { tokenizeEmployeeSearch } from '@/lib/employee-search-tokens'
import { tokenizeDetachmentSearch } from '@/lib/detachment-search-tokens'
import { foldAccents } from '@/lib/text/unaccent'
import { personHref, siteHref, type PortalKind } from './portal-hrefs'

export type PortalPersonHit = { id: string; label: string; meta?: string; href: string }
export type PortalSiteHit = { id: string; label: string; meta?: string; href: string }
export type PortalSearchResult = { portal: PortalKind; people: PortalPersonHit[]; sites: PortalSiteHit[] }

const DEFAULT_LIMIT = 8
// An SA/supervisor holds ≤26 detachments today; the slice keeps a freak row count under the
// PostgREST URL ceiling instead of letting `.in()` truncate silently.
const MAX_SCOPE_IDS = 100

export async function searchPortalEntities(
  q: string,
  opts: { limit?: number } = {},
): Promise<PortalSearchResult> {
  // SA wins (owner decision 2026-10-19): every linked SA also carries 'supervisor'
  // (lib/roles.ts computeRolesForEmployeeType('sa') → guard, supervisor, sa), so a
  // supervisor-first check meant a real SA never got the SA routes (portal-hrefs.ts
  // saSiteHref / personHref). Only an account WITHOUT 'sa' gets the supervisor routes.
  // Roles are read through the active-account gate: a deactivated or pending account holds none.
  const portal: PortalKind = (await getMyActiveRoles()).includes('sa') ? 'sa' : 'supervisor'
  const empty: PortalSearchResult = { portal, people: [], sites: [] }

  const { error, supabase, user, isAdmin } = await requireSAScope()
  if (error || !user) return empty
  // Admins have the full admin palette; an unscoped list here would be the very leak this avoids.
  if (isAdmin) return empty

  const trimmed = q.trim()
  if (trimmed.length < 2) return empty

  const allowed = await getAccessibleDetachmentIds(supabase, user.id, false)
  if (!allowed || allowed.length === 0) return empty
  const scope = allowed.slice(0, MAX_SCOPE_IDS)
  const limit = Math.max(1, Math.min(opts.limit ?? DEFAULT_LIMIT, 20))

  const nameTokens = tokenizeEmployeeSearch(trimmed)
  const escapedCode = trimmed.replace(/[%_]/g, (m) => `\\${m}`)
  const siteTokens = tokenizeDetachmentSearch(trimmed)

  const EMP_SELECT = 'id, full_name, position, guard_code, detachments!detachment_id(name)'
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const db = supabase as any
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const scopeEmployees = (query: any) =>
    query
      // wide-scope-ok: own scope ≤26 detachments, sliced to MAX_SCOPE_IDS
      .in('detachment_id', scope)
      .not('status', 'in', `(${EMPLOYEE_TRAINING_ONLY_STATUSES.join(',')})`)
      .not('status', 'in', `(${EMPLOYEE_INACTIVE_STATUSES.join(',')})`)
      .order('full_name')
      .limit(limit)

  async function namePath() {
    if (nameTokens.length === 0) return { data: [] as unknown[] }
    let query = db.from('employees').select(EMP_SELECT)
    for (const t of nameTokens) query = query.ilike('full_name_unaccent', `%${foldAccents(t)}%`)
    return scopeEmployees(query)
  }
  async function codePath() {
    return scopeEmployees(db.from('employees').select(EMP_SELECT).ilike('guard_code', `${escapedCode}%`))
  }
  async function sitePath() {
    if (siteTokens.length === 0) return [] as unknown[]
    const SITE_SELECT = 'id, name, city, status, clients(name)'
    let direct = db.from('detachments').select(SITE_SELECT)
    for (const t of siteTokens) direct = direct.or(`name.ilike.%${t}%,city.ilike.%${t}%`)
    // wide-scope-ok: own scope ≤26 detachments, sliced to MAX_SCOPE_IDS
    direct = direct.in('id', scope).neq('status', 'terminated').order('name').limit(limit)

    // The builders are lazy thenables: nothing is sent until awaited. Run the direct query alongside the
    // clients-name lookup -> dependent viaClient chain so the former does not wait behind two round trips.
    async function viaClientRows() {
      let clientQuery = db.from('clients').select('id')
      for (const t of siteTokens) clientQuery = clientQuery.ilike('name', `%${t}%`)
      const { data: clientRows } = await clientQuery
      const clientIds = ((clientRows ?? []) as Array<{ id: string }>).map((r) => r.id)
      if (clientIds.length === 0) return { data: [] as unknown[] }
      return db
        .from('detachments')
        .select(SITE_SELECT)
        // wide-scope-ok: own scope ≤26 detachments, sliced to MAX_SCOPE_IDS
        .in('id', scope)
        // wide-scope-ok: clients matching the typed tokens, intersected with the own scope above
        .in('client_id', clientIds)
        .neq('status', 'terminated')
        .order('name')
        .limit(limit)
    }
    const [directRes, viaClient] = await Promise.all([direct, viaClientRows()])
    return [...(directRes.data ?? []), ...(viaClient.data ?? [])]
  }

  const [nameRes, codeRes, siteRows] = await Promise.all([namePath(), codePath(), sitePath()])

  const seenPeople = new Set<string>()
  const people: PortalPersonHit[] = []
  for (const r of [...(nameRes.data ?? []), ...(codeRes.data ?? [])] as Array<{
    id: string; full_name: string | null; position: string | null; guard_code: string | null
    detachments?: { name?: string | null } | null
  }>) {
    if (seenPeople.has(r.id)) continue
    seenPeople.add(r.id)
    const meta = [r.guard_code, r.detachments?.name].filter(Boolean).join(' · ')
    people.push({ id: r.id, label: r.full_name ?? '', ...(meta ? { meta } : {}), href: personHref(portal, r.id) })
    if (people.length >= limit) break
  }

  const seenSites = new Set<string>()
  const sites: PortalSiteHit[] = []
  for (const r of siteRows as Array<{ id: string; name: string | null; city: string | null; clients?: { name?: string | null } | null }>) {
    if (seenSites.has(r.id)) continue
    seenSites.add(r.id)
    const meta = [r.clients?.name, r.city].filter(Boolean).join(' · ')
    sites.push({ id: r.id, label: r.name ?? '', ...(meta ? { meta } : {}), href: siteHref(portal, { id: r.id, name: r.name ?? "", clientName: r.clients?.name ?? null }) })
    if (sites.length >= limit) break
  }

  return { portal, people, sites }
}
