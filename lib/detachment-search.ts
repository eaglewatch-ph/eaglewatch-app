'use server'

import { createClient } from '@/lib/supabase/server'
import { getMyActiveRoles, requireUser } from '@/lib/auth'
import { isAdminRole } from '@/lib/roles'
import { tokenizeDetachmentSearch } from '@/lib/detachment-search-tokens'
import { parseClientNumber } from '@/lib/clients/client-identity'
import { UUID_RE } from '@/lib/uuid'

export type DetachmentSearchResult = {
  id: string
  name: string
  city: string | null
  area: string | null
  status: string | null
  client_name: string | null
}

export type DetachmentSearchOpts = {
  // Match against status. Defaults to TRUE — excludes detachments with
  // status='terminated' (per the operational dropdown rule). Pass false
  // to include terminated detachments (master-list use-cases: client
  // detachment list, accounting, admin materials).
  activeOnly?: boolean
  // Whitelist override. When provided, only detachments whose status is
  // in this list are returned, ignoring `activeOnly`. Detachments have
  // three statuses (operational, single_post, terminated) so this is
  // rarely needed — most callers want one of the named sets below.
  statusIn?: readonly string[]
  // Restrict to a specific client (by id). Most pickers know the client
  // context from the form they're embedded in.
  clientId?: string
  // Only detachments in this area (detachments.area, e.g. 'NCR'). The "Part of" picker passes the form's Area so it offers only
  // mains the pool-integrity trigger would accept (same company AND area).
  area?: string
  // Hard cap on rows returned.
  limit?: number
  // Leave these detachment ids out (the "Part of" picker passes the detachment being edited). Capped at 20
  // ids; anything that is not a uuid is dropped. The offline search ignores it; the server trigger is the backstop.
  excludeIds?: readonly string[]
  // Only detachments that are not themselves a sub-detachment (parent_detachment_id IS NULL).
  onlyTopLevel?: boolean
  // Leave out the Eaglewatch main office (is_main_office = false).
  notMainOffice?: boolean
}

// Status whitelist constants live in `lib/detachment-statuses.ts` so
// client components can import them too (this file is `'use server'`).

const DEFAULT_LIMIT = 20
const MAX_EXCLUDE_IDS = 20

// Supervisors are admitted too: supervisor-filable movement types (On Duty - Borrowed) need the picker, and RLS
// ("detachments: authenticated read", "clients: authenticated read") already lets any active user read these rows.
// Roles only, not requireSaOrAdmin / requireSupervisorOrAdmin: those load stores / detachment_supervisors just to gate.
async function requireDetachmentReader(): Promise<void> {
  await requireUser() // signed out: redirect to /login, like the requireSaOrAdmin gate this replaced
  const roles = await getMyActiveRoles()
  if (!isAdminRole(roles) && !roles.includes('sa') && !roles.includes('supervisor')) {
    throw new Error('Forbidden: SA, supervisor, or admin role required')
  }
}

export async function searchDetachments(
  q: string,
  opts: DetachmentSearchOpts = {},
): Promise<DetachmentSearchResult[]> {
  await requireDetachmentReader()

  const tokens = tokenizeDetachmentSearch(q)
  if (tokens.length === 0) return []

  const supabase = await createClient()
  const limit = opts.limit ?? DEFAULT_LIMIT

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  function applyFilters(query: any) {
    if (opts.statusIn && opts.statusIn.length > 0) {
      query = query.in('status', opts.statusIn as readonly string[])
    } else if (opts.activeOnly !== false) {
      query = query.neq('status', 'terminated')
    }
    if (opts.clientId) {
      query = query.eq('client_id', opts.clientId)
    }
    if (opts.area) {
      query = query.eq('area', opts.area)
    }
    // excludeIds comes from the browser: only uuids are interpolated into the PostgREST filter string.
    const excluded = (opts.excludeIds ?? []).filter((id) => UUID_RE.test(id)).slice(0, MAX_EXCLUDE_IDS)
    if (excluded.length > 0) {
      query = query.not('id', 'in', `(${excluded.join(',')})`)
    }
    if (opts.onlyTopLevel) {
      query = query.is('parent_detachment_id', null)
    }
    if (opts.notMainOffice) {
      query = query.eq('is_main_office', false)
    }
    return query
  }

  // Direct path: AND each token across name OR city at the detachments
  // table. Multiple .or() calls AND at the PostgREST layer.
  function buildDirectPath() {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let query: any = (supabase as any)
      .from('detachments')
      .select('id, name, city, area, status, clients(name)')
    for (const t of tokens) {
      query = query.or(`name.ilike.%${t}%,city.ilike.%${t}%`)
    }
    return applyFilters(query).order('name').limit(limit)
  }

  // Client path: resolve client_ids via clients.name (or Client ID) match, then filter
  // detachments by client_id. Cheaper than embed filtering and works for
  // multi-token AND.
  async function buildClientPath() {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let clientQuery: any = (supabase as any).from('clients').select('id')
    for (const t of tokens) {
      // An all-digit token is also a Client ID ("053" -> 53), OR-ed with the name match for that token.
      const parsed = /^\d+$/.test(t) ? parseClientNumber(t) : null
      const n = parsed?.ok ? parsed.value : null
      clientQuery = n == null
        ? clientQuery.ilike('name', `%${t}%`)
        : clientQuery.or(`name.ilike.%${t}%,client_number.eq.${n}`)
    }
    const { data: clientRows } = await clientQuery
    const clientIds = (clientRows ?? []).map((r: { id: string }) => r.id)
    if (clientIds.length === 0) return { data: [] as unknown[] }
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const detQuery: any = (supabase as any)
      .from('detachments')
      .select('id, name, city, area, status, clients(name)')
      // wide-scope-ok: clients matching the typed search tokens, and the query is .limit()-capped
      .in('client_id', clientIds)
    return applyFilters(detQuery).order('name').limit(limit)
  }

  const [directRes, clientRes] = await Promise.all([
    buildDirectPath(),
    buildClientPath(),
  ])

  // Merge: dedupe by id, direct results first (the typical search hit),
  // then client results, then re-cap.
  const seen = new Set<string>()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const merged: any[] = []
  for (const row of [...(directRes.data ?? []), ...(clientRes.data ?? [])]) {
    if (seen.has(row.id)) continue
    seen.add(row.id)
    merged.push(row)
    if (merged.length >= limit) break
  }

  return merged.map((r) => ({
    id: r.id,
    name: r.name ?? '',
    city: r.city ?? null,
    area: r.area ?? null,
    status: r.status ?? null,
    client_name: r.clients?.name ?? null,
  }))
}

// Single-detachment resolution by id, used by pickers to render the
// initially-selected label without a separate full-list load.
export async function getDetachmentById(id: string): Promise<DetachmentSearchResult | null> {
  if (!id) return null
  await requireDetachmentReader()

  const supabase = await createClient()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data } = await (supabase as any)
    .from('detachments')
    .select('id, name, city, area, status, clients(name)')
    .eq('id', id)
    .maybeSingle()
  if (!data) return null
  return {
    id: data.id,
    name: data.name ?? '',
    city: data.city ?? null,
    area: data.area ?? null,
    status: data.status ?? null,
    client_name: data.clients?.name ?? null,
  }
}
