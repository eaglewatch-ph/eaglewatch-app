import 'server-only'
import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { getCoverageForDetachments, coverageFiguresOf, type CoverageEntry } from '@/lib/detachments/coverage'
import { resolvePools } from '@/lib/detachments/pools'
import { needFromPoolFigures } from '@/lib/placement/need'
import { resolveScreeningCriteria } from '@/lib/screening/resolve'
import { loadGuardSignalsBatch, ZERO_SIGNALS } from '@/lib/fit/data'
import { classifyDeploymentFit } from '@/lib/fit/classify'
import { getFitWeights } from '@/lib/fit/settings'
import { haversineKm } from '@/lib/geo/haversine'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { selectAllInChunks } from '@/lib/supabase/chunked-in'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import { rosterSlots } from './sizing'
import { rankCandidates, partitionByGroup } from './candidates'
import { excludePoolMates } from './candidate-pool'
import { buildSourceBalance, filterTransfers, sortTransfers } from './transfers'
import { ROSTER_CANDIDATE_STATUSES, ROSTER_TRANSFER_STATUSES } from './statuses'
import type {
  RosterTarget,
  RosterPlan,
  CandidateInput,
  RankTargetContext,
  TransferMode,
} from './types'
import type { RawScreeningCriteria } from '@/lib/screening/types'

// ---------------------------------------------------------------------------
// Private helper: compose address parts into one string (mirrors the private
// composeAddress in lib/placement/data.ts — kept local to avoid an export
// change in that module).
// ---------------------------------------------------------------------------
function composeAddress(r: {
  address_1: string | null
  address_2: string | null
  city: string | null
}): string | null {
  const parts = [r.address_1, r.address_2, r.city]
    .map((p) => (p ?? '').trim())
    .filter(Boolean)
  return parts.length ? parts.join(', ') : null
}

// ---------------------------------------------------------------------------
// C2a — loadRosterTarget
// ---------------------------------------------------------------------------

export async function loadRosterTarget(detachmentId: string): Promise<RosterTarget | null> {
  const supabase = await createClient()

  // A lost read throws in all three below: read as "nothing there" it would call the site missing, or rank
  // guards as if it had no screening limits.
  const { data: det, error: detError } = await (supabase as any)
    .from('detachments')
    .select(
      'id, name, city, area, address_1, address_2, latitude, longitude, reliever_ratio, md_bdo_pattern, client_id, clients!client_id(name)',
    )
    .eq('id', detachmentId)
    .maybeSingle()
  if (detError) throw new Error(detError.message)

  if (!det) return null

  const clientId: string | null = det.client_id ?? null

  // Batch-read screening criteria for detachment + client (two small reads,
  // parallel so we don't serialize round-trips).
  const [detCritRows, clientCritRows] = await Promise.all([
    (supabase as any)
      .from('screening_criteria')
      .select('id, client_id, detachment_id, min_age, max_age, min_height_cm, min_education, extra')
      .eq('detachment_id', detachmentId)
      .maybeSingle(),
    clientId
      ? (supabase as any)
          .from('screening_criteria')
          .select('id, client_id, detachment_id, min_age, max_age, min_height_cm, min_education, extra')
          .eq('client_id', clientId)
          .is('detachment_id', null)
          .maybeSingle()
      : Promise.resolve({ data: null, error: null }),
  ])
  const critError = detCritRows.error ?? clientCritRows.error
  if (critError) throw new Error(critError.message)

  const detCrit: RawScreeningCriteria | null = detCritRows.data ?? null
  const clientCrit: RawScreeningCriteria | null = clientCritRows.data ?? null
  const criteria = resolveScreeningCriteria(clientCrit, detCrit)

  const hasCriteria =
    criteria.min_age != null ||
    criteria.max_age != null ||
    criteria.min_height_cm != null ||
    criteria.min_education != null

  // Live need from the target's POOL (main + live subs, spec §4) via getCoverageForDetachments. The builder is
  // admin-only, so the full pool is visible (§8): a sub target reads its main's pooled figures.
  const today = getRequestTodayPHT()
  const cov = await getCoverageForDetachments(supabase, [detachmentId], today, { withRelievers: true })
  const entry = cov.get(detachmentId)
  const pf = entry ? coverageFiguresOf(entry).relievers : undefined
  const need = pf
    ? needFromPoolFigures(pf)
    : { need: 0, regularGap: 0, relieverGap: 0, source: 'none' as const }

  let poolMemberIds: string[] = [detachmentId]
  let poolMainName: string | null = null
  if (entry?.kind === 'own') {
    poolMemberIds = entry.memberIds
  } else if (entry?.kind === 'pooled') {
    // A pooled entry carries only the main's id: re-read the members from the resolver.
    const { pools } = await resolvePools(supabase, [detachmentId], today)
    poolMemberIds = pools.get(entry.mainId)?.memberIds ?? [entry.mainId, detachmentId]
    poolMainName = entry.mainName
  }
  if (!poolMemberIds.includes(detachmentId)) poolMemberIds = [...poolMemberIds, detachmentId]

  // clients embed from PostgREST can be an array or object depending on FK cardinality
  const clientName: string | null =
    Array.isArray(det.clients) ? (det.clients[0]?.name ?? null) : (det.clients?.name ?? null)

  return {
    detachmentId,
    name: det.name,
    clientName,
    city: det.city ?? null,
    address: composeAddress(det),
    lat: det.latitude ?? null,
    lng: det.longitude ?? null,
    criteria,
    hasCriteria,
    need,
    poolMemberIds,
    poolMainName,
  }
}

// ---------------------------------------------------------------------------
// C2b — loadCandidatePool
// ---------------------------------------------------------------------------

export async function loadCandidatePool(
  target: RosterTarget,
  opts: { transferMode: TransferMode },
): Promise<RosterPlan> {
  const supabase = await createClient()
  const admin = createAdminClient()
  const slots = rosterSlots(target.need)

  // -------------------------------------------------------------------------
  // Stage 1: Fetch all candidate-status employees, exclude same-detachment
  // (JS filter to keep bench guards with null detachment_id).
  // NOTE: employees has two FKs to detachments; disambiguate with !detachment_id.
  // -------------------------------------------------------------------------
  // Eight of these columns — the home geocode the distance proxy is computed
  // from, the address, the birth date and the screening attributes — are closed
  // to every signed-in user by the employees column grant, and the candidate
  // ranking is built out of exactly those. So this one query runs as the service
  // role; every caller is behind requireAdminSection('deployment') in the
  // roster-builder page and actions.
  const allEmployees = await fetchAllRows<any>(() =>
    (admin as any)
      // pii-read: service-role — requireAdminSection('deployment') at every roster-builder caller
      .from('employees')
      .select(
        'id, full_name, guard_code, status, start_date, birth_date, height_feet, height_inches, educational_attainment, latitude, longitude, street, city, detachment_id, detachments!detachment_id(name)',
      )
      .in('status', ROSTER_CANDIDATE_STATUSES as unknown as string[])
      .order('id', { ascending: true }),
  )

  // Filter out guards already at this site OR anywhere in its pool: a move within the pool is internal and
  // changes no capacity (keep null-detachment bench guards)
  const pool = excludePoolMates<any>(allEmployees, target.poolMemberIds)

  // -------------------------------------------------------------------------
  // Stage 2: Assign group, compute cheap pre-rank distance proxy
  // -------------------------------------------------------------------------
  type PoolRow = {
    id: string
    full_name: string
    guard_code: string | null
    status: string
    start_date: string | null
    birth_date: string | null
    height_feet: number | null
    height_inches: number | null
    educational_attainment: string | null
    latitude: number | null
    longitude: number | null
    street: string | null
    city: string | null
    detachment_id: string | null
    detachments: { name: string } | null
    // computed below
    _group: 'available' | 'transfer'
    _distanceKm: number | null
  }

  const poolTagged: PoolRow[] = pool.map((e: any) => {
    const group: 'available' | 'transfer' = ROSTER_TRANSFER_STATUSES.has(e.status)
      ? 'transfer'
      : 'available'
    const hasHomeGeocode = e.latitude != null && e.longitude != null
    const hasTargetGeocode = target.lat != null && target.lng != null
    const distanceKm =
      hasHomeGeocode && hasTargetGeocode
        ? haversineKm(e.latitude, e.longitude, target.lat!, target.lng!)
        : null
    return { ...e, _group: group, _distanceKm: distanceKm }
  })

  // -------------------------------------------------------------------------
  // Stage 3: Pre-rank cheap slice — PER GROUP (distance asc nulls-last, then
  // tenure asc). Slicing each group independently guarantees the Transfers
  // group is represented even when nearby bench guards would otherwise fill
  // the whole window (and vice-versa) — see plan C2 step 2.4.
  // -------------------------------------------------------------------------
  const minSliceSize = Math.max(150, slots.total + slots.buffer)

  const cheapPreRankSlice = (rows: PoolRow[], size: number): PoolRow[] =>
    [...rows]
      .sort((a, b) => {
        // distance asc, nulls last
        if (a._distanceKm !== null && b._distanceKm !== null) {
          if (a._distanceKm !== b._distanceKm) return a._distanceKm - b._distanceKm
        } else if (a._distanceKm !== null) return -1
        else if (b._distanceKm !== null) return 1

        // tenure: earlier start_date = longer tenure → sort asc
        const aDate = a.start_date ?? '9999-99-99'
        const bDate = b.start_date ?? '9999-99-99'
        return aDate < bDate ? -1 : aDate > bDate ? 1 : 0
      })
      .slice(0, size)

  const slice = [
    ...cheapPreRankSlice(poolTagged.filter((e) => e._group === 'available'), minSliceSize),
    ...cheapPreRankSlice(poolTagged.filter((e) => e._group === 'transfer'), minSliceSize),
  ]
  const sliceIds = slice.map((e: any) => e.id)

  // -------------------------------------------------------------------------
  // Stage 4: Enrich slice with signals
  // -------------------------------------------------------------------------
  const signalsMap = await loadGuardSignalsBatch(sliceIds)

  // -------------------------------------------------------------------------
  // Stage 5: Transfer enrichment
  //   - source coverage (reliever result) → sourceBalance
  //   - overqualifiedAtSource (screening)
  // -------------------------------------------------------------------------
  const transferSlice = slice.filter((e: any) => e._group === 'transfer')
  const distinctSourceDetIds = Array.from(
    new Set(transferSlice.map((e: any) => e.detachment_id).filter(Boolean) as string[]),
  )

  const sourceCoverageMap =
    distinctSourceDetIds.length > 0
      ? await getCoverageForDetachments(supabase, distinctSourceDetIds, getRequestTodayPHT(), { withRelievers: true })
      : new Map<string, CoverageEntry>()

  // Source screening criteria: batch-read by detachment_id AND their client_ids.
  // We need the detachments' client_ids first; the employees embed only has the
  // detachment name. Fetch detachments to get client_ids.
  const sourceDetRows =
    distinctSourceDetIds.length > 0
      ? await selectAllInChunks<any>(distinctSourceDetIds, (chunk) =>
          (supabase as any)
            .from('detachments')
            .select('id, client_id')
            .in('id', chunk),
        )
      : []

  const sourceDetClientId = new Map<string, string | null>()
  for (const r of sourceDetRows) sourceDetClientId.set(r.id, r.client_id ?? null)

  const sourceClientIds = Array.from(
    new Set(sourceDetRows.map((r: any) => r.client_id).filter(Boolean) as string[]),
  )

  const [sourceDetCritRows, sourceClientCritRows] = await Promise.all([
    distinctSourceDetIds.length > 0
      ? selectAllInChunks<any>(distinctSourceDetIds, (chunk) =>
          (supabase as any)
            .from('screening_criteria')
            .select('id, client_id, detachment_id, min_age, max_age, min_height_cm, min_education, extra')
            .in('detachment_id', chunk),
        )
      : Promise.resolve([] as any[]),
    sourceClientIds.length > 0
      ? selectAllInChunks<any>(sourceClientIds, (chunk) =>
          (supabase as any)
            .from('screening_criteria')
            .select('id, client_id, detachment_id, min_age, max_age, min_height_cm, min_education, extra')
            .in('client_id', chunk)
            .is('detachment_id', null),
        )
      : Promise.resolve([] as any[]),
  ])

  const sourceDetCritMap = new Map<string, RawScreeningCriteria>()
  for (const r of sourceDetCritRows) if (r.detachment_id) sourceDetCritMap.set(r.detachment_id, r)

  const sourceClientCritMap = new Map<string, RawScreeningCriteria>()
  for (const r of sourceClientCritRows) if (r.client_id) sourceClientCritMap.set(r.client_id, r)

  // -------------------------------------------------------------------------
  // Stage 6: Availability date (temp-out candidates — one batched query)
  // We only need this for 'available' group guards that might be on leave/out.
  // Batch read the LATEST non-cancelled out-movement for everyone in the slice.
  // -------------------------------------------------------------------------
  const availabilityDateMap = new Map<string, string | null>()
  if (sliceIds.length > 0) {
    const returnRows = await selectAllInChunks<any>(sliceIds, (chunk) =>
      (supabase as any)
        .from('guard_movement_reports')
        .select('guard_id, expected_return')
        .in('guard_id', chunk)
        .not('review_status', 'in', '(cancelled,withdrawn)')
        .not('expected_return', 'is', null)
        .order('guard_id', { ascending: true })
        .order('expected_return', { ascending: false }),
    )
    // Pick the latest expected_return per guard. Each guard_id appears in exactly
    // one chunk, and within a chunk rows are ordered expected_return DESC, so the
    // first row seen for any guard across the flattened result is its latest —
    // safe even though selectAllInChunks pages each chunk (id breaks ties) and concatenates them.
    const seen = new Set<string>()
    for (const r of returnRows) {
      if (!seen.has(r.guard_id)) {
        seen.add(r.guard_id)
        availabilityDateMap.set(r.guard_id, r.expected_return ?? null)
      }
    }
  }

  // -------------------------------------------------------------------------
  // Stage 7: Build CandidateInput[] for the ranked engine
  // -------------------------------------------------------------------------
  const asOf = getRequestTodayPHT()

  const candidateInputs: CandidateInput[] = slice.map((e: any) => {
    const signals = signalsMap.get(e.id) ?? ZERO_SIGNALS
    const isTransfer = e._group === 'transfer'
    const sourceDetachmentId: string | null = isTransfer ? (e.detachment_id ?? null) : null
    const sourceDetName: string | null =
      isTransfer && e.detachments
        ? (Array.isArray(e.detachments) ? (e.detachments[0]?.name ?? null) : (e.detachments.name ?? null))
        : null

    // Source balance (transfers only)
    let sourceBalance = null
    if (isTransfer && sourceDetachmentId) {
      const cov = sourceCoverageMap.get(sourceDetachmentId)
      const figures = cov ? coverageFiguresOf(cov).relievers : undefined
      if (cov && figures) {
        // A source that is a sub is judged with its pool; say so in the label (owner wording).
        const label = cov.kind === 'pooled'
          ? `${sourceDetName ?? ''} (pooled with ${cov.mainName})`
          : (sourceDetName ?? '')
        sourceBalance = buildSourceBalance(sourceDetachmentId, label, figures)
      }
    }

    // Overqualified at source (transfers only)
    let overqualifiedAtSource = false
    if (isTransfer && sourceDetachmentId) {
      const clientId = sourceDetClientId.get(sourceDetachmentId) ?? null
      const srcDetCrit = sourceDetCritMap.get(sourceDetachmentId) ?? null
      const srcClientCrit = clientId ? (sourceClientCritMap.get(clientId) ?? null) : null
      const srcResolved = resolveScreeningCriteria(srcClientCrit, srcDetCrit)
      const verdict = classifyDeploymentFit(
        {
          birth_date: e.birth_date,
          height_feet: e.height_feet,
          height_inches: e.height_inches,
          educational_attainment: e.educational_attainment,
        },
        srcResolved,
        asOf,
      )
      overqualifiedAtSource = verdict.kind === 'overqualified'
    }

    const hasHomeGeocode = e.latitude != null && e.longitude != null

    return {
      guardId: e.id,
      fullName: e.full_name,
      guardCode: e.guard_code ?? null,
      status: e.status,
      group: e._group,
      guard: {
        id: e.id,
        birth_date: e.birth_date ?? null,
        height_feet: e.height_feet ?? null,
        height_inches: e.height_inches ?? null,
        educational_attainment: e.educational_attainment ?? null,
        status: e.status,
        startDate: e.start_date ?? null,
        signals,
      },
      // Reuse the distance computed in Stage 2 (same haversine inputs).
      distanceKm: e._distanceKm,
      homeLat: e.latitude ?? null,
      homeLng: e.longitude ?? null,
      // Distance counts in score only when measured from a real home geocode
      distanceCountsInScore: hasHomeGeocode,
      availabilityDate: availabilityDateMap.get(e.id) ?? null,
      sourceDetachmentId,
      sourceDetachmentName: sourceDetName,
      sourceBalance,
      overqualifiedAtSource,
    } satisfies CandidateInput
  })

  // -------------------------------------------------------------------------
  // Stage 8: Score, rank, partition, filter + sort transfers
  // -------------------------------------------------------------------------
  const ctx: RankTargetContext = { criteria: target.criteria, need: target.need }
  const weights = await getFitWeights({ strict: true }) // the built-in weights would rank differently without saying so

  const ranked = rankCandidates(candidateInputs, ctx, weights, asOf)
  const { available, transfer } = partitionByGroup(ranked)
  const filteredTransfers = filterTransfers(transfer, opts.transferMode)
  const sortedTransfers = sortTransfers(filteredTransfers)

  // -------------------------------------------------------------------------
  // Stage 9: Return RosterPlan — plain JSON (no Maps, no class instances)
  // -------------------------------------------------------------------------
  return {
    target,
    slots,
    available,
    transfers: sortedTransfers,
    transferMode: opts.transferMode,
  }
}

// ---------------------------------------------------------------------------
// C2c — Draft readers
// ---------------------------------------------------------------------------

export async function listRosterDrafts(detachmentId: string) {
  const supabase = await createClient()
  const { data, error } = await (supabase as any)
    .from('roster_drafts')
    .select('id, name, transfer_mode, created_at, updated_at')
    .eq('detachment_id', detachmentId)
    .order('updated_at', { ascending: false })
  if (error) throw new Error(error.message)
  return (data ?? []) as {
    id: string
    name: string
    transfer_mode: string
    created_at: string
    updated_at: string
  }[]
}

export async function getRosterDraft(id: string) {
  const supabase = await createClient()
  const { data, error } = await (supabase as any)
    .from('roster_drafts')
    .select('*')
    .eq('id', id)
    .maybeSingle()
  if (error) throw new Error(error.message)
  return data as {
    id: string
    detachment_id: string
    name: string
    transfer_mode: string
    target_snapshot: unknown
    candidates: unknown
    created_by: string | null
    created_at: string
    updated_at: string
  } | null
}
