'use server'

import { requireAdmin } from '@/lib/auth'
import { getAdminAccess, canViewSection } from '@/lib/admin-rbac/access'
import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { applyDetachmentFilters, resolveAndApplyPreset, readRowsOrThrow, type FilterClient } from '@/lib/detachments/apply-filters'
import { readPinnedDetachmentIds } from '@/lib/dashboard/actions/my-sites'
import { tokenizeDetachmentSearch } from '@/lib/detachment-search-tokens'
import { parseDetachmentFilterFromParams } from '@/lib/detachments/filter'
import type { SerializedFilter } from '@/components/admin/queue-page/bulk-selection'
import { rawDetachmentToMapRow, latestComputedAt } from './pin-record'
import { LENS_DESCRIPTORS } from './lens-registry'
import { HEAT_METRICS } from '@/lib/map-lenses/heat'
import type { MapRow, RawDetachmentMapRow } from './pin-record'
import type { DetachmentClipboardInput } from '../detachment-clipboard'
import { driftingIdsForRows } from '@/lib/detachments/drift'
import { dataGapIdsForRows } from '@/lib/detachments/data-gap'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import { fillCommanderContacts } from './commander-contacts'
import { fillPooledNames } from './pooled-names'
import { loadClientRequirements } from '@/lib/client-requirements/load'
import { effectiveUniform } from '@/lib/client-requirements/resolve'

const ACTIVE = ['operational', 'single_post']

export type MapPinResult = { rows: MapRow[]; terminatedCount: number; coverageComputedAt: string | null; driftingIds: string[]; dataGapIds: string[] }

// All filtered active detachments as map rows, in ≤2 round trips (was ~17):
// ONE main query carries commander + coverage-health as PostgREST embeds —
// explicit FK hints per the hard rule; the health embed arrives as an OBJECT
// (detachment_id is that table's PK → one-to-one detection) and the
// supervisors embed as an ARRAY, both normalized in rawDetachmentToMapRow —
// plus a PARALLEL HEAD count of terminated rows for the UI nudge. The clients
// list is fetched ONLY when a q search needs token→client-name matching, and
// pinned ids ONLY under the My-Sites filter. Filters reuse the SAME helpers +
// the SAME pinned/tokenizer logic as the masterlist page (page.tsx) so map
// pins never drift from the table.
export type FilteredBaseResult = { filtered: RawDetachmentMapRow[]; terminatedCount: number; supabase: Awaited<ReturnType<typeof createClient>> }

// Shared filtered-detachment base used by EVERY lens loader (coverage + workforce).
// Applies the SAME URL filters / preset / pinned / q-token logic as the masterlist,
// in ≤2 round trips: ONE main query carrying commander + coverage-health PostgREST
// embeds (cheap; harmless to non-coverage lenses) + a PARALLEL HEAD count of
// terminated rows for the UI nudge. Each lens layers its own aggregates on top of
// `filtered`. requireAdmin() gates this exported server action directly
// (defense-in-depth — every export of a 'use server' file is a callable endpoint);
// each caller ALSO keeps its own per-section VIEW gate (clients vs deployment/
// discipline), which is what picks the right section per lens — but a caller
// gate cannot protect this endpoint, so the lens-union check below does that.
/**
 * Every section that can legitimately reach this base loader, DERIVED from the
 * two lens registries rather than hand-listed: a lens added with a new
 * rbacSection would otherwise silently lose its map data, and a lens removed
 * would leave a section behind that grants more than any live lens does.
 */
const MAP_BASE_SECTIONS = Array.from(new Set([
  ...LENS_DESCRIPTORS.flatMap((l) => l.rbacSections),
  ...HEAT_METRICS.map((m) => m.rbacSection),
]))

export async function loadFilteredDetachmentBase(serialized: SerializedFilter): Promise<FilteredBaseResult> {
  await requireAdmin()
  // Each LENS caller carries its own canViewSection check, but a caller's gate
  // cannot protect this endpoint: every export of a 'use server' file is its own
  // POST route, so an admin restricted from all of these sections could call
  // this base directly and read the full filtered set — coords, commander embeds
  // and coverage health — without going through any lens. Deny only when NO
  // lens is visible; narrowing further here would break the lenses that key on
  // deployment / discipline / manhour / human-resources / reports-sa instead of clients.
  const baseAccess = await getAdminAccess()
  if (!MAP_BASE_SECTIONS.some((k) => canViewSection(baseAccess, k))) {
    throw new Error('Forbidden: no map lens is visible to your classification')
  }
  const supabase = await createClient()
  // The shell passes the raw URL search params (e.g. `my_sites=1`), so parse with
  // the URL-form parser — NOT parseDetachmentFilter (the serialized `mySites:true`
  // form) — or the My-Sites filter would be silently dropped and pins would drift.
  const filter = parseDetachmentFilterFromParams(serialized as Record<string, string | string[] | undefined>)

  // Global (unfiltered) terminated count for the UI nudge. Cheap HEAD query —
  // kicked off first so it overlaps everything below.
  // Promise.resolve() wraps the Supabase builder (PromiseLike) into a full Promise<number>.
  const terminatedPromise: Promise<number> = Promise.resolve(
    supabase
      .from('detachments')
      .select('id', { count: 'exact', head: true })
      .eq('status', 'terminated')
  ).then(({ count }) => count ?? 0)

  const qTokens = filter.q ? tokenizeDetachmentSearch(filter.q) : []
  // The clients list exists ONLY to match q tokens against client names inside
  // applyDetachmentFilters and to resolve the Client Group post-filter — skip the
  // fetch entirely on the common (no-search, no-group) map load.
  // Paged + error-checked like the list / export / bulk loaders: a failed or capped read must REJECT, never leave a
  // partial list that makes 'No group' match every site (or a group match none).
  let clientList: FilterClient[] = []
  if (qTokens.length || filter.clientGroup) {
    // The in-flight count must not become an unhandled rejection if the read below throws first.
    terminatedPromise.catch(() => {})
    const clients = await readRowsOrThrow<{ id: string; name: string | null; client_number: number | null; client_group_id: string | null }>(
      'the client list', () => (supabase as any).from('clients').select('id, name, client_number, client_group_id'),
    )
    clientList = clients.map((c) => ({ id: c.id, name: c.name ?? '', client_number: c.client_number ?? null, client_group_id: c.client_group_id ?? null }))
  }

  let pinnedIds: string[] = []
  if (filter.mySites) {
    // A failed pins read REJECTS (never looks like "no pins"); the in-flight count must not become an unhandled rejection.
    terminatedPromise.catch(() => {})
    pinnedIds = await readPinnedDetachmentIds()
    // mySites with no pins → nothing to plot (mirrors page zeroPins). Still
    // await the in-flight terminated count: don't abandon it on the pool, and
    // return the real number rather than a misleading 0.
    if (pinnedIds.length === 0) return { filtered: [], terminatedCount: await terminatedPromise, supabase }
  }

  // Site and company contact details are read by the server, after requireAdmin() and the lens check above.
  const contactsDb = createAdminClient()

  // The one main query. Embed filter: .eq on the embedded resource path keeps
  // it a LEFT join (no !inner) — detachments without a DC still return, with
  // an empty detachment_supervisors array.
  const rowsPromise = fetchAllRows<RawDetachmentMapRow>(() =>
    applyDetachmentFilters(
      (contactsDb as any).from('detachments').select(
        'id, name, status, detachment_id, client_id, clients(name), city, area, contact_number, latitude, longitude, geocode_precision, geocode_source, geocode_stale, ' +
        'duty_ds_start, duty_ds_end, duty_ns_start, duty_ns_end, shift_cutoff_time, drift_reconciled_at, ' + // drift_reconciled_at: for the Bundle 2 pin-popup "last reconciled" note
        'detachment_coverage_health!detachment_id(health, authorized, on_duty, computed_at, pooled_into_detachment_id), ' +
        // contact_number dropped from this embed — closed to `authenticated`
        // by the employees column grant; getDetachmentMapPins re-fills
        // dc_contact below via fillCommanderContacts, keyed by the `id` this embed
        // still carries (pin-record.ts stays a pure, PII-free transform).
        'detachment_supervisors!detachment_id(position, employees!employee_id(id, full_name))'
      )
        .eq('detachment_supervisors.position', 'Detachment Commander')
        .in('status', ACTIVE),
      filter, { clientList, pinnedIds, qTokens },
    )
  )

  const [raw, terminatedCount] = await Promise.all([rowsPromise, terminatedPromise])
  const filtered = await resolveAndApplyPreset(supabase, raw, filter, clientList, contactsDb)
  return { filtered, terminatedCount, supabase }
}

export async function getDetachmentMapPins(serialized: SerializedFilter): Promise<MapPinResult> {
  await requireAdmin()
  // READ gate, not write: read-only-clients admins must still see the map. The
  // edit gate (requireSectionEdit) stays only on refreshCoverageHealthAction.
  const access = await getAdminAccess()
  if (!canViewSection(access, 'clients')) return { rows: [], terminatedCount: 0, coverageComputedAt: null, driftingIds: [], dataGapIds: [] }
  const { filtered, terminatedCount, supabase } = await loadFilteredDetachmentBase(serialized)
  const today = getRequestTodayPHT()
  const rows = filtered.map(rawDetachmentToMapRow)
  const [driftingIds, dataGapIds] = await Promise.all([
    driftingIdsForRows(supabase, filtered as any, today),
    dataGapIdsForRows(createAdminClient(), filtered as any),
    fillCommanderContacts(rows, "requireAdmin() + canViewSection(access,'clients') in map-actions.ts:getDetachmentMapPins"),
    fillPooledNames(supabase, rows),
  ])
  return {
    rows,
    terminatedCount,
    coverageComputedAt: latestComputedAt(filtered),
    driftingIds,
    dataGapIds,
  }
}

export type DrawerProps = { clipboard: DetachmentClipboardInput; rosterClusterIds: string[] }

// Heavy/lazy: the cluster computation + clipboard the Command Drawer needs,
// fetched only when a pin's "Open command center" is clicked.
export async function getDetachmentDrawerProps(id: string): Promise<DrawerProps | { error: string }> {
  await requireAdmin()
  // READ gate, not write (parallels getDetachmentMapPins): a read-only-clients
  // admin opening the Command Drawer from a pin must still get its data.
  const access = await getAdminAccess()
  if (!canViewSection(access, 'clients')) return { error: 'No access to detachments' }
  const supabase = await createClient()

  // The site phone is read by the server, after requireAdmin() and the Clients view gate above.
  const { data: det, error: detError } = await createAdminClient().from('detachments')
    .select('name, client_id, contact_number, address_1, address_2, city, uniform_type, duty_ds_start').eq('id', id).maybeSingle()
  if (detError) {
    console.error('[detachments] drawer site read failed', { error: detError })
    return { error: 'Could not load the detachment. Try again.' }
  }
  if (!det) return { error: 'Detachment not found' }

  // roster cluster: this detachment + any detachment that shares one of its
  // (non-DC) supervisors. Mirrors page.tsx cluster logic, scoped to one id.
  const { data: ownSups } = await supabase.from('detachment_supervisors')
    .select('employee_id').eq('detachment_id', id).neq('position', 'Detachment Commander')
  const empIds = [...new Set(((ownSups ?? []) as { employee_id: string | null }[]).map((r) => r.employee_id).filter((x): x is string => !!x))]
  const cluster = new Set<string>([id])
  for (let i = 0; i < empIds.length; i += 50) {
    const chunk = empIds.slice(i, i + 50)
    const { data } = await supabase.from('detachment_supervisors')
      .select('detachment_id').in('employee_id', chunk).neq('position', 'Detachment Commander')
    for (const r of (data ?? []) as { detachment_id: string }[]) cluster.add(r.detachment_id)
  }

  // The uniform shown is the site's own, else its client's. A failed read says so: it must not copy out as "no uniform".
  const clientReqs = await loadClientRequirements(supabase).catch((error: unknown) => {
    console.error('[detachments] client requirements read failed', { error })
    return null
  })
  if (!clientReqs) return { error: 'Could not load the detachment. Try again.' }

  const d = det as { name: string; client_id: string | null; contact_number: string | null; address_1: string | null; address_2: string | null; city: string; uniform_type: string | null; duty_ds_start: string | null }
  return {
    clipboard: {
      name: d.name, contact_number: d.contact_number, address_1: d.address_1, address_2: d.address_2,
      city: d.city, uniform_type: effectiveUniform(clientReqs.get(d.client_id ?? '')?.values, d.uniform_type), duty_ds_start: d.duty_ds_start,
    },
    rosterClusterIds: [...cluster],
  }
}
