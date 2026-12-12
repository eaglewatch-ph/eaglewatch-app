// lib/deployment-soundoff/read.ts
//
// Server-side reader for Arrival Sound-off obligations. Given an already-
// RBAC-resolved scope, loads the acknowledged Assignment Orders (the arrival
// obligations) + their candidate presence signals, runs the pure
// `deriveArrivalState` per AO, and returns rows for the four UI surfaces
// (admin monitor, supervisor roster, guard self-view, and the alert cron).
//
// SCOPE CONTRACT — read carefully:
//   deployment_soundoffs (and the cross-table reads here) are queried via the
//   service-role admin client (createAdminClient), which BYPASSES RLS. The
//   table is RLS default-deny (migration 20260601120000), so there is no other
//   way to read it. Because admin bypasses RLS, THIS READER IS SCOPE-AGNOSTIC
//   AND TRUSTS THE SCOPE IT IS GIVEN. Callers (pages / actions) MUST resolve
//   authorization FIRST — `requireAdminSection(...)` for the admin monitor,
//   `requireSupervisorOrAdmin(...)` + getAccessibleDetachmentIds for the
//   supervisor roster, or a guard-self check for the guard view — and then pass
//   the resolved `detachmentIds` / `guardId` into `getArrivalObligations`.
//   Never call this reader with an unscoped/untrusted set from a request param.
//
// The PURE signal-assembly helper (`assembleArrivalSignals`) is exported and
// unit-tested separately (__tests__/lib/deployment-soundoff/read-signals.test.ts);
// the DB reader is covered by live smoke.

import { createAdminClient } from '@/lib/supabase/admin'
import { selectAllInChunks, selectInChunks } from '@/lib/supabase/chunked-in'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { phtDayBoundsUtc } from '@/lib/datetime/pht'
import type { ArrivalSort } from '@/lib/deployment-soundoff/dashboard-filters'
import {
  arrivalSoundoffLaunchDate,
  isArrivalSoundoffGloballyEnabled,
} from '@/lib/deployment-soundoff/enabled'
import {
  deriveArrivalState,
  ARRIVAL_OBLIGATION_STATUSES,
  type ArrivalShift,
  type ArrivalSignals,
  type ArrivalStatus,
} from '@/lib/deployment-soundoff/arrival-status'
import {
  ARRIVAL_SETTINGS_KEYS,
  resolveArrivalDefaults,
  resolveEffectiveWindows,
  resolveEffectiveEscalation,
  type ArrivalDefaults,
} from '@/lib/deployment-soundoff/settings'
import { excludeSystemFiledAos } from '@/lib/movements/system-filed'

// ---------------------------------------------------------------------------
// PURE signal-assembly helper (unit-tested)
// ---------------------------------------------------------------------------

/**
 * Assemble the three `ArrivalSignals` from the raw candidate rows for ONE
 * obligation (one movement / guard / detachment / effective date). Pure: no DB,
 * no clock — every input is already loaded + scoped to this guard+detachment.
 *
 * Matching rules (must mirror the obligation spec):
 *   • explicit     = the earlier of the movement's live deployment_soundoff
 *                    (at most one — unique index
 *                    deployment_soundoffs_one_live_per_movement) and the legacy
 *                    `ao_sounded_off`/`ao_sounded_off_at` pair (as method
 *                    'relayed').
 *   • darTimeIn    = earliest DAR `time_in` with workDate >= effectiveDate,
 *                    time_in set, and (if shift known) matching shift.
 *   • soundoffStartAt = earliest daily soundoff `submitted_at` with the DATE
 *                    portion >= effectiveDate and (if shift known) matching
 *                    shift.
 */
export function assembleArrivalSignals(args: {
  effectiveDate: string
  shift: ArrivalShift | null
  /** THIS movement's live (non-voided) deployment_soundoff; null if none. */
  liveSoundoff: { soundedOffAt: string; method: 'verified' | 'relayed' } | null
  /** From ao_sounded_off(_at); method is relayed. Null when not legacy-sounded. */
  legacyAoSoundoff: { soundedOffAt: string } | null
  /** Candidate DAR rows for this guard+detachment. */
  darEntries: { workDate: string; shift: string | null; timeIn: string | null }[]
  /** type='start' daily soundoff rows for this guard+detachment. */
  dailySoundoffs: { submittedAt: string; shift: string | null }[]
}): ArrivalSignals {
  const { effectiveDate, shift } = args

  // --- explicit: earlier of (live deployment_soundoff, legacy ao_sounded_off) ---
  const legacy = args.legacyAoSoundoff
    ? { soundedOffAt: args.legacyAoSoundoff.soundedOffAt, method: 'relayed' as const }
    : null
  const live = args.liveSoundoff
  const explicit = live && legacy ? (legacy.soundedOffAt < live.soundedOffAt ? legacy : live) : live ?? legacy

  // --- darTimeIn: earliest qualifying present time_in ---
  let darTimeIn: string | null = null
  for (const r of args.darEntries) {
    if (!r.timeIn) continue
    if (r.workDate < effectiveDate) continue
    if (shift && r.shift !== shift) continue
    if (!darTimeIn || r.timeIn < darTimeIn) darTimeIn = r.timeIn
  }

  // --- soundoffStartAt: earliest qualifying daily start (date-portion compare) ---
  let soundoffStartAt: string | null = null
  for (const r of args.dailySoundoffs) {
    if (r.submittedAt.slice(0, 10) < effectiveDate) continue
    if (shift && r.shift !== shift) continue
    if (!soundoffStartAt || r.submittedAt < soundoffStartAt) soundoffStartAt = r.submittedAt
  }

  return { explicit, darTimeIn, soundoffStartAt }
}

// ---------------------------------------------------------------------------
// DB reader (covered by live smoke, not unit-tested)
// ---------------------------------------------------------------------------

export type ArrivalObligationRow = {
  movementId: string
  guardId: string
  guardName: string
  guardCode: string | null
  /** The guard's linked auth user id (for the pre-deadline reminder); null = no inbox. */
  guardUserId: string | null
  detachmentId: string | null
  detachmentName: string | null
  shift: ArrivalShift | null
  effectiveDate: string
  acknowledgedAt: string
  status: ArrivalStatus
  /** Non-voided deployment_soundoffs id (for the void action); null if none. */
  explicitSoundoffId: string | null
  /** Who recorded the satisfying explicit sound-off + their role — the attestation
   *  record. Null when auto-satisfied (DAR/daily), still unsatisfied, or when a
   *  legacy ao_sounded_off confirmation won (it carries no recorder of its own). */
  recordedByName: string | null
  recordedByRole: string | null
  /** Sweep idempotency stamps (null until the matching notification has fired). */
  overdueNotifiedAt: string | null
  reminderSentAt: string | null
  escalatedNotifiedAt: string | null
  /** Effective per-detachment reminder window (minutes) for the sweep. */
  reminderMinutes: number
  /** Rung-2 (officer) escalation stamp; stored in the legacy-named
   *  arrival_escalation_supervisor_at column. Null until the officer rung
   *  has fired. */
  officerEscalatedAt: string | null
  /** Effective escalation tier-1 threshold (minutes after deadline) for the sweep. */
  escalationTier1Minutes: number
  /** Effective escalation tier-2 threshold (minutes after deadline) for the sweep. */
  escalationTier2Minutes: number
  /** Guard self-file proof from the satisfying explicit sound-off (verified). */
  verifiedLatitude: number | null
  verifiedLongitude: number | null
  verifiedPhotoUrl: string | null
  /** Set when that photo file was deleted by the old orphan cleanup (photo_url kept). */
  verifiedPhotoLostAt: string | null
  verifiedPhotoLostReason?: string | null
}

type AoRow = {
  id: string
  guard_id: string
  detachment_id: string | null
  effective_date: string
  reviewed_at: string | null
  ao_shift: string | null
  shift: string | null
  ao_sounded_off: boolean | null
  ao_sounded_off_at: string | null
  arrival_overdue_notified_at: string | null
  arrival_reminder_sent_at: string | null
  arrival_escalated_notified_at: string | null
  arrival_escalation_supervisor_at: string | null
  guard: { full_name: string | null; guard_code: string | null; user_id: string | null } | null
  detachment: {
    name: string | null
    duty_ds_start: string | null
    duty_ns_start: string | null
    is_arrival_soundoff_enabled: boolean | null
    arrival_grace_minutes: number | null
    arrival_reminder_minutes: number | null
    arrival_escalation_tier1_minutes: number | null
    arrival_escalation_tier2_minutes: number | null
  } | null
}

type DeploymentSoundoffRow = {
  id: string
  movement_id: string
  sounded_off_at: string
  method: 'verified' | 'relayed'
  recorded_by: string | null
  recorded_by_role: string | null
  latitude: number | null
  longitude: number | null
  photo_url: string | null
  photo_lost_at: string | null
  photo_lost_reason: string | null
}

type DarRow = {
  guard_id: string
  detachment_id: string | null
  work_date: string
  shift: string | null
  time_in: string | null
}

type DailySoundoffRow = {
  guard_id: string
  detachment_id: string | null
  shift: string | null
  submitted_at: string
}

function asArrivalShift(s: string | null): ArrivalShift | null {
  return s === 'DS' || s === 'NS' ? s : null
}

// ---------------------------------------------------------------------------
// Urgency sort (pure, exported for unit testing)
// ---------------------------------------------------------------------------

/** Rank by how much an obligation needs a deployment officer's attention.
 *  overdue (action needed now) < pending (watch) < confirmed (resolved). */
function urgencyRank(state: ArrivalStatus['state']): number {
  if (state === 'overdue') return 0
  if (state === 'pending') return 1
  return 2 // confirmed
}

/**
 * "Most-overdue-first" comparator for the admin monitoring view (backlog
 * small-item #2). Orders by: unresolved-before-resolved (overdue → pending →
 * confirmed), then EARLIEST deadline first (a deadline furthest in the past is
 * the most overdue; a soonest-upcoming deadline is the most urgent pending),
 * then a stable movementId tiebreak so pagination is deterministic.
 */
export function compareArrivalUrgency(a: ArrivalObligationRow, b: ArrivalObligationRow): number {
  const ra = urgencyRank(a.status.state)
  const rb = urgencyRank(b.status.state)
  if (ra !== rb) return ra - rb
  // Earliest deadline first. Both come from computeArrivalDeadline (valid ISO).
  if (a.status.deadline !== b.status.deadline) {
    return a.status.deadline < b.status.deadline ? -1 : 1
  }
  return a.movementId < b.movementId ? -1 : a.movementId > b.movementId ? 1 : 0
}

/** Stable, locale-aware tiebreak by movementId so pagination is deterministic. */
function movementIdTiebreak(a: ArrivalObligationRow, b: ArrivalObligationRow): number {
  return a.movementId < b.movementId ? -1 : a.movementId > b.movementId ? 1 : 0
}

/** Case/diacritics-insensitive name compare (Filipino names). `full_name` is the
 *  canonical "Last, First M.", so A–Z here is effectively surname order. */
function compareByGuardName(a: ArrivalObligationRow, b: ArrivalObligationRow): number {
  const c = (a.guardName ?? '').localeCompare(b.guardName ?? '', 'en', { sensitivity: 'base' })
  return c !== 0 ? c : movementIdTiebreak(a, b)
}

function compareByDetachmentName(a: ArrivalObligationRow, b: ArrivalObligationRow): number {
  const c = (a.detachmentName ?? '').localeCompare(b.detachmentName ?? '', 'en', { sensitivity: 'base' })
  return c !== 0 ? c : movementIdTiebreak(a, b)
}

/**
 * Shared per-AO derivation: given an already-loaded + already-scoped set of
 * acknowledged Assignment Order rows (each with the guard/detachment embeds and
 * the legacy ao_sounded_off pair), batch-load the candidate presence signals
 * (deployment_soundoffs / dar_entries / guard_soundoffs), run
 * `assembleArrivalSignals` + `deriveArrivalState` per AO, and return one
 * ArrivalObligationRow per input AO (same order). No clock/scope/kill-switch
 * concerns — the caller handles those before loading the AOs.
 *
 * Extracted from getArrivalObligations to keep the load/scope step separate
 * from the per-AO signal-batching + derivation.
 */
async function deriveObligationsForAos(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  admin: any,
  aos: AoRow[],
  globals: ArrivalDefaults,
): Promise<ArrivalObligationRow[]> {
  if (aos.length === 0) return []

  // Batch the candidate signals across all loaded AOs.
  const aoIds = aos.map((a) => a.id)
  const guardIds = Array.from(new Set(aos.map((a) => a.guard_id)))
  const minEffective = aos.reduce(
    (min, a) => (a.effective_date < min ? a.effective_date : min),
    aos[0].effective_date,
  )

  // Each proof read pages every chunk to the end and THROWS on a failed read: a chunk cut at
  // PostgREST's 1,000 rows (or dropped on an error) would show an arrived guard as Overdue.
  // All three tables have an `id` primary key, so the default tiebreak applies.
  // The three candidate-signal fetches are independent (all keyed on aoIds /
  // guardIds / minEffective computed above; none consumes another's
  // result). Run them concurrently to cut the serial round-trip chain.
  // The two guard-keyed reads carry NO detachment filter: a detachment id list can run past a few hundred
  // (h12) and cannot ride along in every 50-guard chunk. The index below keys by guard|detachment, so
  // another post's rows are never matched to an assignment order.
  const [deploymentSoundoffs, darRows, dailyRows] = await Promise.all([
    // deployment_soundoffs: non-voided rows for the loaded movements.
    selectAllInChunks<DeploymentSoundoffRow>(aoIds, (chunk) =>
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (admin as any)
        .from('deployment_soundoffs')
        .select('id, movement_id, sounded_off_at, method, recorded_by, recorded_by_role, latitude, longitude, photo_url, photo_lost_at, photo_lost_reason')
        .in('movement_id', chunk)
        .is('voided_at', null),
    ),

    // dar_entries: present + time_in set, for the loaded guards,
    // work_date >= the earliest effective date in the set. Per-AO date/shift
    // filtering is applied in assembleArrivalSignals.
    guardIds.length === 0
      ? Promise.resolve([] as DarRow[])
      : selectAllInChunks<DarRow>(guardIds, (chunk) =>
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          (admin as any)
            .from('dar_entries')
            .select('guard_id, detachment_id, work_date, shift, time_in')
            .in('guard_id', chunk)
            .eq('status_code', 'present')
            .not('time_in', 'is', null)
            .gte('work_date', minEffective),
        ),

    // guard_soundoffs: type='start' for the loaded guards,
    // submitted_at >= the earliest effective date (as a day floor).
    guardIds.length === 0
      ? Promise.resolve([] as DailySoundoffRow[])
      : selectAllInChunks<DailySoundoffRow>(guardIds, (chunk) =>
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          (admin as any)
            .from('guard_soundoffs')
            .select('guard_id, detachment_id, shift, submitted_at')
            .in('guard_id', chunk)
            .eq('type', 'start')
            .gte('submitted_at', phtDayBoundsUtc(minEffective).gteUtc)
            .is('deleted_at', null),
        ),
  ])

  // Index the batched signals for per-AO lookup.
  // At most one live sound-off per movement (unique index
  // deployment_soundoffs_one_live_per_movement), so a plain id → row map.
  const liveSoundoffByMovement = new Map<string, DeploymentSoundoffRow>()
  for (const s of deploymentSoundoffs) liveSoundoffByMovement.set(s.movement_id, s)
  const keyGD = (g: string, d: string | null) => `${g}|${d ?? ''}`
  const darByGD = new Map<string, DarRow[]>()
  for (const r of darRows) {
    const k = keyGD(r.guard_id, r.detachment_id)
    const arr = darByGD.get(k) ?? []
    arr.push(r)
    darByGD.set(k, arr)
  }
  const dailyByGD = new Map<string, DailySoundoffRow[]>()
  for (const r of dailyRows) {
    const k = keyGD(r.guard_id, r.detachment_id)
    const arr = dailyByGD.get(k) ?? []
    arr.push(r)
    dailyByGD.set(k, arr)
  }

  // Resolve recorder display names for explicit sound-offs (the "who relayed it"
  // attestation). Batched across all loaded sound-offs.
  const recorderIds = Array.from(
    new Set(deploymentSoundoffs.map((s) => s.recorded_by).filter((v): v is string => !!v)),
  )
  const recorderNameById = new Map<string, string>()
  if (recorderIds.length > 0) {
    const profs = await selectInChunks<{ id: string; full_name: string | null }>(
      recorderIds,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (chunk) => (admin as any).from('profiles').select('id, full_name').in('id', chunk),
    )
    for (const p of profs) if (p.full_name) recorderNameById.set(p.id, p.full_name)
  }

  const now = new Date().toISOString()

  // Per AO: build signals, derive state.
  return aos.map((ao) => {
    const shift = asArrivalShift(ao.ao_shift ?? ao.shift)
    const gd = keyGD(ao.guard_id, ao.detachment_id)

    // Effective windows: per-detachment override → global default → built-in.
    const eff = resolveEffectiveWindows(
      {
        arrival_grace_minutes: ao.detachment?.arrival_grace_minutes ?? null,
        arrival_reminder_minutes: ao.detachment?.arrival_reminder_minutes ?? null,
      },
      globals,
    )

    // Effective escalation tiers: per-detachment override → global default → built-in.
    const esc = resolveEffectiveEscalation(
      {
        arrival_escalation_tier1_minutes: ao.detachment?.arrival_escalation_tier1_minutes ?? null,
        arrival_escalation_tier2_minutes: ao.detachment?.arrival_escalation_tier2_minutes ?? null,
      },
      globals,
    )

    const liveRow = liveSoundoffByMovement.get(ao.id) ?? null

    const legacyAoSoundoff =
      ao.ao_sounded_off === true && ao.ao_sounded_off_at
        ? { soundedOffAt: ao.ao_sounded_off_at }
        : null

    const signals = assembleArrivalSignals({
      effectiveDate: ao.effective_date,
      shift,
      liveSoundoff: liveRow ? { soundedOffAt: liveRow.sounded_off_at, method: liveRow.method } : null,
      legacyAoSoundoff,
      darEntries: (darByGD.get(gd) ?? []).map((r) => ({
        workDate: r.work_date,
        shift: r.shift,
        timeIn: r.time_in,
      })),
      dailySoundoffs: (dailyByGD.get(gd) ?? []).map((r) => ({
        submittedAt: r.submitted_at,
        shift: r.shift,
      })),
    })

    const status = deriveArrivalState({
      effectiveDate: ao.effective_date,
      shift,
      shiftTimes: {
        duty_ds_start: ao.detachment?.duty_ds_start ?? null,
        duty_ns_start: ao.detachment?.duty_ns_start ?? null,
      },
      graceMinutes: eff.graceMinutes,
      // reviewed_at is the acknowledgement instant; fall back to effective-day
      // start so the deadline math never sees an undefined anchor.
      acknowledgedAt: ao.reviewed_at ?? phtDayBoundsUtc(ao.effective_date).gteUtc,
      signals,
      now,
    })

    // Attestation: when an EXPLICIT sound-off satisfied the obligation (verified
    // self-file or relayed), surface who recorded it + their role.
    // Auto-satisfied (DAR/daily) rows have no recorder.
    const satisfierIsExplicit = status.satisfiedBy === 'verified' || status.satisfiedBy === 'relayed'
    // The live row attests the arrival only when IT is the winning explicit
    // signal. assembleArrivalSignals breaks ties toward live, so the explicit
    // instant equals the live row's exactly when live won; an earlier legacy
    // ao_sounded_off (relayed, no recorder/GPS of its own) shows neither.
    const liveWon = !!liveRow && signals.explicit?.soundedOffAt === liveRow.sounded_off_at
    const recorder = satisfierIsExplicit && liveWon ? liveRow : null
    const recordedByName = recorder?.recorded_by
      ? recorderNameById.get(recorder.recorded_by) ?? null
      : null
    const recordedByRole = recorder?.recorded_by_role ?? null

    return {
      movementId: ao.id,
      guardId: ao.guard_id,
      guardName: ao.guard?.full_name ?? '',
      guardCode: ao.guard?.guard_code ?? null,
      guardUserId: ao.guard?.user_id ?? null,
      detachmentId: ao.detachment_id,
      detachmentName: ao.detachment?.name ?? null,
      shift,
      effectiveDate: ao.effective_date,
      acknowledgedAt: ao.reviewed_at ?? phtDayBoundsUtc(ao.effective_date).gteUtc,
      status,
      // The void action only acts on an existing explicit sound-off; an auto-
      // satisfied (DAR/daily) or unsatisfied row has none.
      explicitSoundoffId: liveRow?.id ?? null,
      recordedByName,
      recordedByRole,
      overdueNotifiedAt: ao.arrival_overdue_notified_at,
      reminderSentAt: ao.arrival_reminder_sent_at,
      escalatedNotifiedAt: ao.arrival_escalated_notified_at,
      reminderMinutes: eff.reminderMinutes,
      officerEscalatedAt: ao.arrival_escalation_supervisor_at ?? null,
      escalationTier1Minutes: esc.tier1Minutes,
      escalationTier2Minutes: esc.tier2Minutes,
      // GPS/photo proof only surfaces for the satisfying EXPLICIT sound-off
      // (verified self-file / relayed) — `recorder` is null for DAR/daily and for
      // a legacy-won confirmation.
      verifiedLatitude: recorder?.latitude ?? null,
      verifiedLongitude: recorder?.longitude ?? null,
      verifiedPhotoUrl: recorder?.photo_url ?? null,
      verifiedPhotoLostAt: recorder?.photo_lost_at ?? null,
      verifiedPhotoLostReason: recorder?.photo_lost_reason ?? null,
    }
  })
}

// Shared AO embed select string (multi-FK-safe; matches the obligations reader).
const AO_BASE_SELECT =
  'id, guard_id, detachment_id, effective_date, reviewed_at, ao_shift, shift,' +
  ' ao_sounded_off, ao_sounded_off_at,' +
  ' arrival_overdue_notified_at, arrival_reminder_sent_at, arrival_escalated_notified_at,' +
  ' arrival_escalation_supervisor_at,' +
  ' guard:employees!guard_id(full_name, guard_code, user_id),' +
  ' detachment:detachments!detachment_id(name, duty_ds_start, duty_ns_start, is_arrival_soundoff_enabled, arrival_grace_minutes, arrival_reminder_minutes, arrival_escalation_tier1_minutes, arrival_escalation_tier2_minutes)'

/** Scope of one derivation: who/when to read. Everything else (status, sort, paging) is applied by `selectArrivalObligations`. */
export type ArrivalLoadOpts = {
  /** null = all enabled detachments (admin); array = restrict to these (∩ enabled). */
  detachmentIds?: string[] | null
  /** Guard self-view: restrict obligations to this guard (still ∩ enabled). */
  guardId?: string
  dateFrom?: string
  dateTo?: string
}

/** The view applied to a derived set: status filter, row order, page. */
export type ArrivalSelectOpts = {
  /** 'late' = confirmed && late. */
  status?: 'pending' | 'overdue' | 'confirmed' | 'late'
  page?: number
  pageSize?: number
  /** Row order. 'urgency' = most-overdue-first (admin monitor); 'recent'
   *  (default) = newest effective date first (the underlying AO query order,
   *  preserved for the guard self-view / supervisor roster / sweep); the
   *  name_asc/name_desc/det_asc/det_desc keys = A–Z / Z–A by guard or
   *  detachment name (admin table). */
  sort?: ArrivalSort
}

/**
 * Reads and derives EVERY obligation in scope once (AO query order, no status filter, no paging). A page that needs
 * both the state counts and a filtered, paged list calls this once and feeds both from the result
 * (`countArrivalStates`, `selectArrivalObligations`) instead of reading the assignment orders and proofs twice.
 */
export async function loadArrivalObligations(opts: ArrivalLoadOpts): Promise<ArrivalObligationRow[]> {
  // 1. Kill-switch.
  if (!isArrivalSoundoffGloballyEnabled()) return []

  const admin = createAdminClient()
  const launchDate = arrivalSoundoffLaunchDate()

  // 2. Resolve enabled detachment ids (∩ scope if provided).
  // Paged to the end; a failed read (an error, or an error-less status 0 reply) THROWS, so it never looks like
  // "no enabled detachments" (an all-clear): callers catch the throw.
  const enabledDets = await fetchAllRows<{ id: string }>(() =>
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (admin as any)
      .from('detachments')
      .select('id')
      .eq('is_arrival_soundoff_enabled', true)
      .neq('status', 'terminated'),
  )
  let enabledIds: string[] = enabledDets.map((d) => d.id)
  if (opts.detachmentIds != null) {
    const scopeSet = new Set(opts.detachmentIds)
    enabledIds = enabledIds.filter((id) => scopeSet.has(id))
  }
  // No enabled detachments in scope → nothing to show, for EVERY path including
  // the guard self-view. The enabled-detachment constraint must never be dropped:
  // a guard with no enabled post (feature off everywhere, or an empty intersection
  // with a caller-supplied `detachmentIds`) has no obligations. Returning here also
  // guarantees the AO query below is only reached with a non-empty `enabledIds`, so
  // the detachment filter can be applied unconditionally on every branch.
  if (enabledIds.length === 0) return []

  // 3. Query active (acknowledged/deployed) AOs (admin client; multi-FK-safe embeds).
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const buildAoQuery = (chunk: string[] | null) => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let q = (admin as any)
      .from('guard_movement_reports')
      .select(AO_BASE_SELECT)
      .eq('movement_type', 'assignment_order')
      .in('review_status', [...ARRIVAL_OBLIGATION_STATUSES])
      .gte('effective_date', launchDate)
    // System-filed AOs (the roster import's returns, the stale-leave sweep's closers) are
    // bookkeeping: no AO paperwork, so no arrival to confirm (lib/movements/system-filed.ts).
    q = excludeSystemFiledAos(q)
    if (opts.guardId) {
      // Guard self-view: restrict to this guard; the enabled-detachment constraint is applied in JS below
      // (a guard never sees an obligation at a non-enabled post), so no id list rides in the request (h12).
      q = q.eq('guard_id', opts.guardId)
    } else if (chunk) {
      q = q.in('detachment_id', chunk)
    }
    if (opts.dateFrom) q = q.gte('effective_date', opts.dateFrom)
    if (opts.dateTo) q = q.lte('effective_date', opts.dateTo)
    return q.order('effective_date', { ascending: false })
  }

  let aos: AoRow[]
  if (opts.guardId) {
    // Paged to the end (a throw on a failed read), then narrowed to the enabled set in JS.
    const enabledSet = new Set(enabledIds)
    const guardAos = await fetchAllRows<AoRow>(() => buildAoQuery(null))
    aos = guardAos.filter((a) => a.detachment_id != null && enabledSet.has(a.detachment_id))
  } else {
    // Chunk the detachment .in() to dodge URL-length truncation; page each chunk past the 1,000-row cap.
    aos = await selectAllInChunks<AoRow>(enabledIds, (chunk) => buildAoQuery(chunk))
  }

  if (aos.length === 0) return []

  // Resolve the owner-tunable global window/escalation defaults ONCE; the per-AO
  // helper layers the per-detachment override on top of these.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: settingRows, error: settingsErr, status: settingsStatus } = await (admin as any)
    .from('app_settings')
    .select('key, value')
    .in('key', [
      ARRIVAL_SETTINGS_KEYS.defaultGraceMinutes,
      ARRIVAL_SETTINGS_KEYS.defaultReminderMinutes,
      ARRIVAL_SETTINGS_KEYS.escalationHours,
      ARRIVAL_SETTINGS_KEYS.defaultEscalationTier1Minutes,
      ARRIVAL_SETTINGS_KEYS.defaultEscalationTier2Minutes,
    ])
  // An error-less status 0 reply is a network failure: without this the grace windows would silently fall back to the defaults.
  if (settingsErr || settingsStatus === 0) throw new Error('Arrival obligations read failed (settings)')
  const globals = resolveArrivalDefaults((settingRows ?? []) as { key: string; value: string }[])

  // 4-5. Batch the candidate signals + derive each AO's state (shared helper).
  return deriveObligationsForAos(admin, aos, globals)
}

/** Tile counts over a derived set (any status): pending / overdue / confirmed, and `late` = confirmed after the window. */
export function countArrivalStates(rows: ArrivalObligationRow[]): { pending: number; overdue: number; confirmed: number; late: number } {
  const counts = { pending: 0, overdue: 0, confirmed: 0, late: 0 }
  for (const r of rows) {
    if (r.status.state === 'pending') counts.pending++
    else if (r.status.state === 'overdue') counts.overdue++
    else if (r.status.state === 'confirmed') {
      counts.confirmed++
      if (r.status.late) counts.late++
    }
  }
  return counts
}

/**
 * Status filter (in JS — state is derived, not stored), sort, then page, over a derived set. Pure and non-mutating, so
 * the same loaded set can also feed `countArrivalStates`. `total` is the count after the filter, before paging.
 */
export function selectArrivalObligations(
  all: ArrivalObligationRow[],
  opts: ArrivalSelectOpts,
): { rows: ArrivalObligationRow[]; total: number } {
  // 6. Status filter. Copy even without a filter: the sort below is in place.
  let rows = opts.status
    ? all.filter((r) => {
        if (opts.status === 'late') return r.status.state === 'confirmed' && r.status.late
        return r.status.state === opts.status
      })
    : [...all]

  // 7. Sort. 'urgency' = most-overdue-first for the admin monitor; name_*/det_*
  //    = A–Z / Z–A column sorts; otherwise the AO query's effective-date-desc
  //    order is preserved. Sort BEFORE paginating so the chosen order holds
  //    across pages (not just within a page).
  switch (opts.sort) {
    case 'urgency':
      rows.sort(compareArrivalUrgency)
      break
    case 'name_asc':
      rows.sort(compareByGuardName)
      break
    case 'name_desc':
      rows.sort((a, b) => -compareByGuardName(a, b))
      break
    case 'det_asc':
      rows.sort(compareByDetachmentName)
      break
    case 'det_desc':
      rows.sort((a, b) => -compareByDetachmentName(a, b))
      break
    default:
      break
  }

  const total = rows.length
  // Pagination after derivation is fine for this volume (obligations are bounded
  // by acknowledged AOs in enabled detachments on/after launch).
  if (opts.page != null && opts.pageSize != null) {
    const start = (opts.page - 1) * opts.pageSize
    rows = rows.slice(start, start + opts.pageSize)
  }

  return { rows, total }
}

/** Load + select in one call, for the callers that need one view (roster, guard self-view, sweep, export). */
export async function getArrivalObligations(opts: ArrivalLoadOpts & ArrivalSelectOpts): Promise<{ rows: ArrivalObligationRow[]; total: number }> {
  return selectArrivalObligations(await loadArrivalObligations(opts), opts)
}

/**
 * Count of obligations effective TODAY (PHT) that are currently OVERDUE for one
 * detachment — the per-detachment health-card KPI (backlog small-item #3).
 *
 * Returns `null` (the caller HIDES the KPI) when the feature is dark globally OR
 * the detachment isn't arrival-enabled; returns a number (>= 0) when it is. This
 * keeps the KPI off every non-pilot detachment's card while the feature rolls
 * out, instead of showing a misleading "0".
 */
export async function getArrivalOverdueTodayForDetachment(
  detachmentId: string,
  today: string,
): Promise<number | null> {
  if (!isArrivalSoundoffGloballyEnabled()) return null

  const admin = createAdminClient()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: det, error: detErr } = await (admin as any)
    .from('detachments')
    .select('is_arrival_soundoff_enabled')
    .eq('id', detachmentId)
    .maybeSingle()
  if (detErr) throw new Error('Arrival overdue count read failed (detachment)')
  if (det?.is_arrival_soundoff_enabled !== true) return null

  const { total } = await getArrivalObligations({
    detachmentIds: [detachmentId],
    status: 'overdue',
    dateFrom: today,
    dateTo: today,
  })
  return total
}
