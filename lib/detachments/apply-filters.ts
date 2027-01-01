// Shared detachment filter application — used by BOTH the masterlist page loader
// and the map loader so the two never drift. NOT 'use server' (plain helpers).
import type { DetachmentFilter, DetachmentPreset } from './filter'
import { getDcCoveredDetachmentIds, getSupervisedDetachmentIds } from './supervised-ids'
import { siteInheritsClientRecipients } from './data-gap'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { DETACHMENT_ACTIVE_STATUSES } from '@/lib/detachment-statuses'

// "No site phone": null, empty OR whitespace-only — the contacts quick view
// trims the number, so a value of spaces shows as missing and must be caught
// here too. Shared by the masterlist/map readers and the CSV export loader.
export const NO_PHONE_OR_FILTER = 'contact_number.is.null,contact_number.match.^\\s*$'

/** The company list every detachment loader passes in for q-token matching AND the Client Group filter. client_number
 *  and client_group_id are REQUIRED so a loader that forgets to select one fails typecheck instead of silently matching
 *  fewer sites than the list (spec §4.5). */
export type FilterClient = { id: string; name: string; client_number: number | null; client_group_id: string | null }

export type FilterCtx = {
  // precomputed inputs (the page already computes these; the map loader will too)
  clientList: FilterClient[]
  pinnedIds: string[]
  qTokens: string[]
}

const MAX_CLIENT_IDS_PER_TOKEN = 50
const MAX_CLIENT_IDS_TOTAL = 99
const byNameThenId = (a: FilterClient, b: FilterClient): number =>
  a.name < b.name ? -1 : a.name > b.name ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0

// The companies a search word matches, in a fixed order that does not depend on how the caller read its client list:
// the exact Client ID match first (a digits-only word; exact, so "53" never finds Client ID 530 and "053" finds 53),
// then name matches sorted by name, then id. The list page, export, bulk "select all matching" and the map read their
// lists in different orders; with a caller-ordered list the per-word cap kept a different 50 companies on each surface
// (final review B1-1).
function matchingClientIds(token: string, clientList: FilterClient[]): string[] {
  const asNumber = /^\d+$/.test(token) ? Number(token) : null
  const byNumber = asNumber == null ? [] : clientList.filter((c) => c.client_number === asNumber).sort(byNameThenId)
  const byName = clientList.filter((c) => c.name.toLowerCase().includes(token)).sort(byNameThenId)
  return [...new Set([...byNumber, ...byName].map((c) => c.id))]
}

// Applies the QUERY-LEVEL filters (area, city, company, dar_off / no_phone presets, q tokens,
// mySites) to a PostgREST query builder and returns it. JS-only presets
// (no_supervisor, no_commander, understaffed, critically_short) are handled by
// postFilterByPreset after fetch.
export function applyDetachmentFilters(query: any, filter: DetachmentFilter, ctx: FilterCtx): any {
  if (filter.area) query = query.eq('area', filter.area)
  if (filter.city) query = query.eq('city', filter.city)
  if (filter.company) query = query.eq('client_id', filter.company)
  if (filter.status) query = query.eq('status', filter.status)
  // "No commander" means an ACTIVE site missing its DC — the same set as the
  // ops DC-missing pill/drill and the map (terminated sites have none by
  // design). An explicit status filter still wins.
  else if (filter.preset === 'no_commander') query = query.in('status', [...DETACHMENT_ACTIVE_STATUSES])
  // 'sub' is a plain column test. 'main' is NOT pushed into the query: it needs the set of ids that are some row's
  // parent, which can be hundreds long, so resolveAndApplyPreset intersects it in JS (never an .in() of ids).
  if (filter.relation === 'sub') query = query.not('parent_detachment_id', 'is', null)
  if (filter.preset === 'dar_off') query = query.eq('is_dar_enabled', false)
  if (filter.preset === 'no_phone') query = query.or(NO_PHONE_OR_FILTER)
  if (filter.preset === 'no_client_emails') {
    // empty text[] OR null — both mean the client contact gets no CI email.
    query = query.or('client_email_recipients.is.null,client_email_recipients.eq.{}')
  }
  const tokenClientIds = ctx.qTokens.map((t) => matchingClientIds(t, ctx.clientList))
  // Every token's ids go into the SAME request URL, so the cap is shared: under 100 ids in total (h12), at most 50 per
  // token, split evenly between the tokens that match a company.
  const matchingTokens = tokenClientIds.filter((ids) => ids.length > 0).length
  const perToken = Math.min(MAX_CLIENT_IDS_PER_TOKEN, Math.floor(MAX_CLIENT_IDS_TOTAL / Math.max(1, matchingTokens)))
  ctx.qTokens.forEach((t, i) => {
    const orParts = [`name.ilike.%${t}%`, `city.ilike.%${t}%`]
    // PostgREST/Vercel silently truncates long URLs (CLAUDE.md hard rule h12).
    if (tokenClientIds[i].length > 0) orParts.push(`client_id.in.(${tokenClientIds[i].slice(0, perToken).join(',')})`)
    query = query.or(orParts.join(','))
  })
  if (filter.mySites) query = query.in('id', ctx.pinnedIds)
  return query
}

// JS anti-joins for presets whose id-set can exceed .in()/URL limits.
export function postFilterByPreset<T extends { id: string }>(
  rows: T[], preset: DetachmentPreset | undefined,
  sets: { supervised: Set<string>; understaffed: Set<string>; criticallyShort?: Set<string>; dcCovered?: Set<string> },
): T[] {
  if (preset === 'no_supervisor') return rows.filter((r) => !sets.supervised.has(r.id))
  if (preset === 'no_commander') return rows.filter((r) => !(sets.dcCovered?.has(r.id) ?? false))
  if (preset === 'understaffed') return rows.filter((r) => sets.understaffed.has(r.id))
  if (preset === 'critically_short') return rows.filter((r) => sets.criticallyShort?.has(r.id) ?? false)
  return rows
}

// The Client Group filter, as a JS post-filter on client_id (like the presets above: 'No group' is ~90 companies,
// too wide for an .in() on client_id — scripts/check-wide-scope-filters.mjs). 'none' keeps sites whose company has no
// group (or that have no known company); a group id keeps sites of that group's companies, so an unknown / garbled
// id simply matches nothing.
export function postFilterByClientGroup<T extends { client_id?: string | null }>(
  rows: T[], clientGroup: string | undefined, clientList: FilterClient[],
): T[] {
  if (!clientGroup) return rows
  const groupOf = new Map<string, string | null>(clientList.map((c) => [c.id, c.client_group_id]))
  return rows.filter((r) => {
    const g = (r.client_id ? groupOf.get(r.client_id) : null) ?? null
    return clientGroup === 'none' ? g === null : g === clientGroup
  })
}

// Runs a read that REJECTS on failure and re-throws it as "Could not read <what>: <reason>" (original kept as
// `cause`) — the one readable message shape every list / bulk / export read of a filter's inputs uses, so callers
// can never treat a failure as "nothing matched".
export async function orReadError<T>(what: string, read: () => Promise<T>): Promise<T> {
  try {
    return await read()
  } catch (e) {
    const reason = e instanceof Error ? e.message : String(e)
    throw new Error(`Could not read ${what}: ${reason}`, { cause: e })
  }
}

// Pages a filter-input read (PostgREST caps one response at 1,000 rows, so a bare select would silently drop
// everything past it and the filter would act on a partial set), failing closed via orReadError.
export function readRowsOrThrow<T>(what: string, build: () => any, tiebreak = 'id'): Promise<T[]> {
  return orReadError(what, () => fetchAllRows<T>(build, 1000, { tiebreak }))
}

// Resolves the id-set the active JS-only preset needs (LAZILY — only the matching
// one is fetched) and applies postFilterByPreset. Shared by the masterlist page
// loader and the map loader so the two never drift on preset semantics.
// THROWS if a preset read fails (never returns an empty/partial set): the list page and the map surface it as
// their error state, and the bulk resolver maps it to "Could not read the selection".
// Also applies the Client Group filter, which needs `clientList` (carrying client_group_id): a caller that sets
// filter.clientGroup but passes no list THROWS rather than returning the unfiltered set.
// `contactsDb` reads the companies' recipient lists, which only the server reads: every caller passes the service-role
// client, built after its own gate.
export async function resolveAndApplyPreset<T extends { id: string; client_id?: string | null }>(
  supabase: any, rows: T[], filter: DetachmentFilter, clientList?: FilterClient[], contactsDb: any = supabase,
): Promise<T[]> {
  if (filter.clientGroup) {
    if (!clientList) throw new Error('Could not read the client list: it was not loaded for the Client Group filter')
    rows = postFilterByClientGroup(rows, filter.clientGroup, clientList)
  }
  // relation=main: keep the rows that have a sub. The parent ids are read over ALL detachments (not just the
  // filtered rows), so a sub that the other filters hide still makes its main a main. Paged + fail-closed.
  if (filter.relation === 'main') {
    const links = await readRowsOrThrow<{ id: string; parent_detachment_id: string | null }>(
      'the main/sub links',
      () => supabase.from('detachments').select('id, parent_detachment_id').not('parent_detachment_id', 'is', null),
      'id',
    )
    const parentIds = new Set<string>(links.map((l) => l.parent_detachment_id).filter((x): x is string => !!x))
    rows = rows.filter((r) => parentIds.has(r.id))
  }
  // no_client_emails: query already narrowed to sites with empty own recipients;
  // this second pass excludes any that inherit from their client (client has
  // non-empty client_email_recipients). Paged (one row per client; id tiebreak) so a long client list is complete.
  if (filter.preset === 'no_client_emails') {
    const clients = await readRowsOrThrow<{ id: string; client_email_recipients: string[] | null }>(
      'the client email recipients',
      // pii-read: service-role — every caller passes the admin client after requireAdmin() on the Clients screens
      () => contactsDb.from('clients').select('id, client_email_recipients'),
      'id',
    )
    const clientsWithRecipients = new Set<string>(
      clients
        .filter((c) => (c.client_email_recipients ?? []).length > 0)
        .map((c) => c.id),
    )
    return rows.filter((r) => !siteInheritsClientRecipients(
      { client_id: r.client_id ?? null, client_email_recipients: [] },
      clientsWithRecipients,
    ))
  }
  if (filter.preset !== 'no_supervisor' && filter.preset !== 'no_commander' && filter.preset !== 'understaffed' && filter.preset !== 'critically_short') return rows
  const supervised = filter.preset === 'no_supervisor' ? await orReadError('the supervisor assignments', () => getSupervisedDetachmentIds(supabase)) : new Set<string>()
  // No active Detachment Commander — the SAME covered set as the ops
  // "DC missing" pill and its drill (permanent-out DCs do not count).
  const dcCovered = filter.preset === 'no_commander' ? await orReadError('the commander assignments', () => getDcCoveredDetachmentIds(supabase)) : new Set<string>()
  // detachment_coverage_health has no `id` column: its primary key is `detachment_id` (unique per row), so that is
  // the paging tiebreak. One read serves both coverage presets.
  const health = filter.preset === 'understaffed' || filter.preset === 'critically_short'
    ? await readRowsOrThrow<{ detachment_id: string; authorized: number; on_duty: number; health: string | null; pooled_into_detachment_id: string | null }>(
        'the coverage health snapshot',
        () => supabase.from('detachment_coverage_health').select('detachment_id, authorized, on_duty, health, pooled_into_detachment_id'),
        'detachment_id',
      )
    : []
  const understaffed = new Set<string>(
    filter.preset === 'understaffed'
      // A sub's row is 'pooled' (own numbers, no verdict): the pool is counted once, at its main. Only health === 'pooled'
      // marks it — a stale pooled_into_detachment_id on any other row is ignored.
      ? health.filter((r) => r.health !== 'pooled' && r.authorized > 0 && r.on_duty < r.authorized).map((r) => r.detachment_id)
      : [],
  )
  // Reuse the SAME snapshot health column the red chip counts (health === 'red'),
  // so the "critically short" filter and the chip total can never drift.
  const criticallyShort = new Set<string>(
    filter.preset === 'critically_short' ? health.filter((r) => r.health === 'red').map((r) => r.detachment_id) : [],
  )
  return postFilterByPreset(rows, filter.preset, { supervised, understaffed, criticallyShort, dcCovered })
}
