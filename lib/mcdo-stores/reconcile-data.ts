import 'server-only'
import { rankCandidates, type StoreLite } from '@/lib/mcdo-stores/match'
import { resolveDerivedForDetachments } from '@/lib/mcdo-stores/derived'
import { MCDO_CLIENT_ID, EAGLEWATCH_AGENCY } from '@/lib/mcdo-stores/constants'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { DETACHMENT_ACTIVE_STATUSES } from '@/lib/detachment-statuses'
import { loadGuardCoverage } from '@/lib/mcdo-stores/coverage-load'
import { UNAVAILABLE_COVERAGE } from '@/lib/mcdo-stores/coverage'
import type {
  DetachmentLite, ReconRow, ReportBuckets, ReconCounts, ReconcileData,
  ReconClassification, LinkedRow,
} from '@/app/dashboard/reports/securityassistant/mcdonalds/stores/reconcile/types'

// "Active" = the canonical non-terminal detachment statuses (operational,
// single_post). Using the shared constant keeps this in lockstep with the rest
// of the app if a new status is ever added.
const ACTIVE_STATUSES = [...DETACHMENT_ACTIVE_STATUSES]
const ACTIVE_SET = new Set<string>(ACTIVE_STATUSES)

// Assemble the full reconcile payload. `supabase` is the server client (RLS) —
// fine here, all McDo rows are visible to admins/supervisors/SAs. Every detachment
// status is loaded (terminated ones carry guard red flags); the client's Status
// filter narrows the view, and the header counts stay "active linked / active total".
// `opts.coverage: false` skips the guard reads entirely (a server-action response render, where the client keeps its
// own snapshot, hard rule h21): every row then carries UNAVAILABLE_COVERAGE and `coverageLoaded` is false.
// `today` is the request's PHT date (getRequestTodayPHT) for the last-sound-off lookback window and `nowIso` for "on shift now".
export async function loadReconcileData(
  supabase: any,
  opts: { today: string; nowIso: string; coverage?: boolean },
): Promise<ReconcileData> {
  // 1. Every McDo detachment. Paged: a plain select stops at PostgREST's 1,000-row cap, and a throwing
  // read (page error boundary) beats a quietly short queue.
  const detachments = await fetchAllRows<DetachmentLite>(
    () => supabase
      .from('detachments')
      .select('id, name, status, city, area, latitude, longitude, store_code')
      .eq('client_id', MCDO_CLIENT_ID),
  )

  // 2. All stores (we need both linked + unlinked). Paged: the table passes PostgREST's 1,000-row cap, and a
  // truncated read would show real stores as missing candidates / their detachments as unlinked. A failed read
  // throws (the page's error boundary) rather than rendering an empty queue.
  const stores = await fetchAllRows<StoreLite & { detachment_id: string | null; closed_at: string | null }>(
    () => supabase
      .from('mcdo_stores')
      .select('id, store_code, store_name, region, pc, agency, detachment_id, closed_at'),
  )
  // Candidate pool = every unlinked store INCLUDING closed ones (badged in the queue, never bulk-confirmed).
  // The manual picker and the "Eaglewatch stores unlinked" list stay open-only.
  const candidatePool: StoreLite[] = stores
    .filter((s) => !s.detachment_id)
    .map(({ detachment_id: _omit, ...rest }) => rest)
  const unlinkedStores: StoreLite[] = candidatePool.filter((s) => !s.closed_at)
  const closedUnlinkedStores: StoreLite[] = candidatePool.filter((s) => !!s.closed_at)
  const linkedDetIds = new Set(stores.filter((s) => s.detachment_id).map((s) => s.detachment_id as string))

  // 3. Recon classifications.
  const reconData = await fetchAllRows<{ detachment_id: string; classification: ReconClassification; note: string | null }>(
    () => supabase.from('mcdo_detachment_recon').select('detachment_id, classification, note'),
    1000,
    { tiebreak: 'detachment_id' },
  )
  const reconByDet = new Map<string, { classification: ReconClassification; note: string | null }>()
  for (const r of reconData) reconByDet.set(r.detachment_id, { classification: r.classification, note: r.note })

  // 3b. Roving posts' store lists. Paged with the pair's own tiebreak (a page boundary inside one post must not drop a pair). A pair whose store is
  // not in the read is skipped (cannot happen with the foreign key).
  const rovingPairs = await fetchAllRows<{ detachment_id: string; mcdo_store_id: string }>(
    () => supabase.from('mcdo_roving_stores').select('detachment_id, mcdo_store_id'),
    1000,
    { tiebreak: ['detachment_id', 'mcdo_store_id'] },
  )
  const storeLiteById = new Map(stores.map(({ detachment_id: _omit, ...rest }) => [rest.id, rest]))
  const rovingByDet = new Map<string, StoreLite[]>()
  for (const p of rovingPairs) {
    const st = storeLiteById.get(p.mcdo_store_id)
    if (!st) continue
    const list = rovingByDet.get(p.detachment_id) ?? []
    list.push(st)
    rovingByDet.set(p.detachment_id, list)
  }

  // 4. Derived SA names + guard coverage for all detachments in view.
  // A failed guard read must read as "unavailable" on screen, never as zero guards (the rest of the page still renders).
  const coverageLoaded = opts.coverage !== false
  const [derived, coverage] = await Promise.all([
    resolveDerivedForDetachments(supabase, detachments.map((d) => d.id)),
    coverageLoaded
      ? loadGuardCoverage(supabase, detachments, opts.today, opts.nowIso).catch((e: unknown) => {
        console.error('[mcdo-recon] guard coverage unavailable', e)
        return null
      })
      : Promise.resolve(null),
  ])
  const coverageOf = (id: string) => coverage?.get(id) ?? UNAVAILABLE_COVERAGE

  // 5. Queue rows = detachments that are neither linked nor classified.
  const rows: ReconRow[] = []
  const classified: ReportBuckets['classified'] = []
  for (const det of detachments) {
    const isLinked = linkedDetIds.has(det.id)
    const recon = reconByDet.get(det.id)
    if (isLinked) continue
    if (recon) {
      classified.push({
        detachment: det, classification: recon.classification, note: recon.note, coverage: coverageOf(det.id),
        ...(recon.classification === 'roving' ? { rovingStores: rovingByDet.get(det.id) ?? [] } : {}),
      })
      continue
    }
    rows.push({
      detachment: det,
      candidates: rankCandidates(det.name, candidatePool, { limit: 5 }),
      saName: derived.get(det.id)?.sa_name ?? null,
      coverage: coverageOf(det.id),
    })
  }

  // 5b. Linked pairs (the Linked tab): one per store carrying a detachment_id.
  const detById = new Map(detachments.map((d) => [d.id, d]))
  const linkedRows: LinkedRow[] = []
  // A store linked to a detachment outside this read (not a McDo detachment, or hidden from the viewer) would be in no list at all.
  const storesLinkedElsewhere: StoreLite[] = []
  for (const s of stores) {
    if (!s.detachment_id) continue
    const det = detById.get(s.detachment_id)
    const { detachment_id: _omit, ...store } = s
    if (!det) { storesLinkedElsewhere.push(store); continue }
    linkedRows.push({ detachment: det, store, saName: derived.get(det.id)?.sa_name ?? null, coverage: coverageOf(det.id) })
  }

  // 6. Store-side bucket: ours but unlinked.
  const storesOursUnlinked = unlinkedStores.filter((s) => s.agency === EAGLEWATCH_AGENCY)

  // 7. Counts (active only).
  const active = detachments.filter((d) => ACTIVE_SET.has(d.status))
  const activeLinked = active.filter((d) => linkedDetIds.has(d.id)).length
  const activeResolved = active.filter((d) => linkedDetIds.has(d.id) || reconByDet.has(d.id)).length
  const activeFranchise = active.filter((d) => reconByDet.get(d.id)?.classification === 'franchise').length
  const counts: ReconCounts = { activeTotal: active.length, activeLinked, activeResolved, activeFranchise }

  // Sort the queue: most-confident first so bulk-confirm candidates surface at top.
  rows.sort((a, b) => (b.candidates[0]?.score ?? 0) - (a.candidates[0]?.score ?? 0))

  const openStores: StoreLite[] = stores.filter((s) => !s.closed_at).map(({ detachment_id: _omit, ...rest }) => rest)

  return { rows, linkedRows, unlinkedStores, closedUnlinkedStores, openStores, report: { classified, storesOursUnlinked, storesLinkedElsewhere }, counts, coverageLoaded }
}

// Lightweight counts-only reader for the Stores-tab header badge (no candidate
// scoring). The three reads are independent — run them in parallel to keep the
// hot Stores-page load fast. All three are paged (the 1,000-row cap) and THROW on a read error, so a failed
// read can never come back as zero detachments / zero linked; the caller shows "—" instead.
export async function getReconCounts(supabase: any): Promise<ReconCounts> {
  const [active, linkedStores, reconRows] = await Promise.all([
    fetchAllRows<{ id: string; status: string }>(
      () => supabase.from('detachments').select('id, status')
        .eq('client_id', MCDO_CLIENT_ID).in('status', ACTIVE_STATUSES),
    ),
    // Paged: linked stores pass the 1,000-row cap, and a truncated read would under-count "linked".
    fetchAllRows<{ detachment_id: string }>(
      () => supabase.from('mcdo_stores').select('detachment_id').not('detachment_id', 'is', null),
    ),
    fetchAllRows<{ detachment_id: string; classification: ReconClassification }>(
      () => supabase.from('mcdo_detachment_recon').select('detachment_id, classification'),
      1000,
      { tiebreak: 'detachment_id' },
    ),
  ])
  const linked = new Set(linkedStores.map((s) => s.detachment_id))
  const classifiedSet = new Set(reconRows.map((r) => r.detachment_id))
  const franchiseSet = new Set(reconRows.filter((r) => r.classification === 'franchise').map((r) => r.detachment_id))
  const activeLinked = active.filter((d) => linked.has(d.id)).length
  const activeResolved = active.filter((d) => linked.has(d.id) || classifiedSet.has(d.id)).length
  const activeFranchise = active.filter((d) => franchiseSet.has(d.id)).length
  return { activeTotal: active.length, activeLinked, activeResolved, activeFranchise }
}
