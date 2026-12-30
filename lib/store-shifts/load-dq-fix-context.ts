// lib/store-shifts/load-dq-fix-context.ts
//
// Evidence + suggestions for the store-shifts Data-quality Fix buttons.
// Deliberately NOT part of loadShiftRollup: that loader also feeds the
// dashboard cards, the PDF routes and the nightly snapshot cron, none of
// which need sound-off evidence. Called only by the two client Dashboards (McdoStoresAnalytics / PsStoresAnalytics),
// only for editors, and only for the detachment ids that appear in `dq`.

import { selectAllInChunks } from '@/lib/supabase/chunked-in'
import { addDaysPHT, phtDayBoundsUtc } from '@/lib/datetime/pht'
import { dedupeSinceUtc } from './dq-notify-sa'
import {
  hasLiveRequirement, collectDriftingStores, countLedgerForStore, idofCoversStore, isSavedCountStandIn,
  type DriftingStore, type DutyWindowInput,
} from '@/app/dashboard/admin/master-lists/stores/duty-utils'
import { distinctIdofHours } from './idof-basis'
import { aggregateSoundoffEvidence, EMPTY_SHIFT_EVIDENCE, EVIDENCE_LOOKBACK_DAYS, type EvShift, type SoundoffEvidenceRow } from './dq-evidence'
import { suggestDqFix, suggestWindowDetailed, dqFixKey, type DqFix, type StoreEvidence } from './dq-fix-suggest'
import { shiftConfidence, weakestTier, type ShiftConfidence, type Tier } from './evidence-strength'
import type { DqItem } from './manpower-rollup'
import { backfillableShifts, windowFillState } from './window-fill'
import type { ClientShiftConfig } from './clients'
import type { IdofEntry } from '@/types/master-lists'

export { EVIDENCE_LOOKBACK_DAYS } from './dq-evidence'

export interface BackfillSuggestion {
  detId: string
  missing: { day: boolean; night: boolean }
  /** Suggested window. `null` when the shift is not missing OR when it is missing but has
   *  no start sound-off with a clock-in time — the dialog shows blank inputs, never the conventional 06:00. */
  day: { start: string; end: string } | null
  night: { start: string; end: string } | null
  /** Confidence behind each MISSING shift's suggestion (spec §5.4). */
  evidence: { day?: ShiftConfidence; night?: ShiftConfidence }
  /** Weakest tier across the missing shifts; `none` when nothing is missing. */
  strength: Tier
  /** Shifts whose SA was already asked inside the dedupe window (a `dq_notify_claims` row). The Ask SAs buttons
   *  leave those pairs out: asking again only returns `already_sent` and burns a rate-limit token. Absent = none. */
  asked?: { day: boolean; night: boolean }
}

export interface DqFixContext {
  fixes: Record<string, DqFix>
  driftingStores: Record<string, DriftingStore>
  backfill: Record<string, BackfillSuggestion>
  today: string
}

type DetRow = DutyWindowInput & { id: string; name: string; status: string; ds_count: number | null; ns_count: number | null; start_date: string | null }

export interface DqFixRawInput {
  dq: DqItem[]
  dets: DetRow[]
  idofs: (IdofEntry & { detachment_id: string })[]
  slots: { detachment_id: string; slot_number: number }[]
  soundoffs: SoundoffEvidenceRow[]
  today: string
  dashboardPath: string
  /** Day-only client (config.dayOnly): there is no night shift to backfill. */
  dayOnly: boolean
  /** `${detId}:${shift}` pairs already asked this week (becomes `BackfillSuggestion.asked`). */
  askedKeys?: readonly string[]
}

const hm = (v: string | null) => (v ? v.slice(0, 5) : null)

export function buildDqFixContext(input: DqFixRawInput): DqFixContext {
  const { dq, dets, idofs, slots, soundoffs, today, dashboardPath, dayOnly } = input
  const askedKeys = new Set(input.askedKeys ?? [])
  const detById = new Map(dets.map((d) => [d.id, d]))
  const idofsByDet = new Map<string, IdofEntry[]>()
  for (const e of idofs) {
    const list = idofsByDet.get(e.detachment_id) ?? []
    list.push(e)
    idofsByDet.set(e.detachment_id, list)
  }
  const slotCount = new Map<string, number>()
  for (const s of slots) slotCount.set(s.detachment_id, (slotCount.get(s.detachment_id) ?? 0) + 1)
  const soEv = aggregateSoundoffEvidence(soundoffs)
  // Day-only client (spec §5.1): guards pick DS/NS by hand and some file a day shift
  // as NS; there is no night shift, so NS rows are day evidence. Night evidence keeps
  // the raw pass (a stray night IDOF item still reads its own rows).
  const soEvDay = dayOnly
    ? aggregateSoundoffEvidence(soundoffs.map((r) => (r.shift === 'NS' ? { ...r, shift: 'DS' } : r)))
    : soEv

  const evByDet = new Map<string, StoreEvidence>()
  for (const d of dets) {
    const list = idofsByDet.get(d.id) ?? []
    const decreases = list
      .filter((e) => e.request_type === 'decrease' && e.post_type === 'permanent' && e.start_date)
      .map((e) => e.start_date as string)
      .sort()
    const so = soEv.get(d.id)
    // Live test on the COUNT ledger (#2380): a saved-count store is still staffed. Hours, decreases and drift keep the real `list`.
    // Case (a): `idofs` is read without a date filter (select('*') by detachment).
    const countLedger = countLedgerForStore(list, { id: d.id, ds_count: d.ds_count, ns_count: d.ns_count, status: d.status, start_date: d.start_date }, idofCoversStore(list))
    evByDet.set(d.id, {
      detId: d.id,
      status: d.status,
      hasLiveRequirement: hasLiveRequirement(countLedger, today),
      savedCount: countLedger.some(isSavedCountStandIn),
      savedDs: Number(d.ds_count ?? 0),
      savedNs: Number(d.ns_count ?? 0),
      latestDecreaseStart: decreases.at(-1) ?? null,
      slotCount: slotCount.get(d.id) ?? 0,
      window: {
        day: { start: hm(d.duty_ds_start), end: hm(d.duty_ds_end) },
        night: { start: hm(d.duty_ns_start), end: hm(d.duty_ns_end) },
      },
      authorizedHours: { day: distinctIdofHours(list, 'day', today), night: distinctIdofHours(list, 'night', today) },
      shifts: { day: soEvDay.get(d.id)?.day ?? { ...EMPTY_SHIFT_EVIDENCE }, night: so?.night ?? { ...EMPTY_SHIFT_EVIDENCE } },
    })
  }

  // Drift only for stores flagged hours_drift (pure, already-loaded inputs).
  const driftDetIds = new Set(dq.filter((i) => i.kind === 'hours_drift').map((i) => i.detId))
  const driftingStores: Record<string, DriftingStore> = {}
  if (driftDetIds.size > 0) {
    const branches = dets.filter((d) => driftDetIds.has(d.id))
    for (const s of collectDriftingStores(branches, idofsByDet, { date: today })) {
      driftingStores[`${s.detachmentId}:${s.shift}`] = s
    }
  }

  // A backfill is only offered for a shift that is BOTH flagged idof_no_window
  // in this dq list AND actually has a blank window. A blank window alone is
  // not enough: a day-post store's night window is blank by design.
  const flagged = new Set(dq.filter((i) => i.kind === 'idof_no_window').map((i) => `${i.detId}:${i.shift}`))

  const fixes: Record<string, DqFix> = {}
  const backfill: Record<string, BackfillSuggestion> = {}
  for (const item of dq) {
    const ev = evByDet.get(item.detId)
    if (!ev) continue
    const hasDrift = `${item.detId}:${item.shift === 'day' ? 'ds' : 'ns'}` in driftingStores
    fixes[dqFixKey(item)] = suggestDqFix(item, ev, { today, dashboardPath, hasDrift, dayOnly })
    if (item.kind === 'idof_no_window' && !backfill[item.detId]) {
      const d = detById.get(item.detId)!
      const missing = backfillableShifts(
        { day: flagged.has(`${item.detId}:day`), night: flagged.has(`${item.detId}:night`) },
        { day: windowFillState(d.duty_ds_start, d.duty_ds_end), night: windowFillState(d.duty_ns_start, d.duty_ns_end) },
        dayOnly,
      )
      const one = (shift: EvShift) => {
        const detailed = suggestWindowDetailed(shift, ev)
        const confidence = shiftConfidence(ev.shifts[shift], detailed)
        return { window: ev.shifts[shift].modalStartHour == null ? null : { start: detailed.start, end: detailed.end }, confidence }
      }
      const dayS = missing.day ? one('day') : null
      const nightS = missing.night ? one('night') : null
      backfill[item.detId] = {
        detId: item.detId,
        missing,
        day: dayS?.window ?? null,
        night: nightS?.window ?? null,
        evidence: { ...(dayS ? { day: dayS.confidence } : {}), ...(nightS ? { night: nightS.confidence } : {}) },
        strength: weakestTier([dayS?.confidence.tier, nightS?.confidence.tier].filter((t): t is Tier => t != null)),
        ...(askedKeys.size > 0
          ? { asked: { day: askedKeys.has(`${item.detId}:day`), night: askedKeys.has(`${item.detId}:night`) } }
          : {}),
      }
    }
  }
  return { fixes, driftingStores, backfill, today }
}

/**
 * The (store, shift) pairs an SA was already asked about inside the dedupe window. `dq_notify_claims` has no session
 * grants, so this needs the service-role client — server-only, and only ever the plain `${detId}:${shift}` keys leave
 * it. A read failure degrades to "nobody asked yet" (the buttons then behave as before); it must never break the page.
 */
export async function loadAskedKeys(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  admin: any,
  detIds: string[],
  today: string,
): Promise<string[]> {
  if (detIds.length === 0) return []
  const since = dedupeSinceUtc(today)
  try {
    const rows = await selectAllInChunks<{ detachment_id: string; shift: string }>(detIds, (chunk) =>
      admin.from('dq_notify_claims')
        .select('detachment_id, shift')
        .in('detachment_id', chunk)
        .gte('claimed_at', since),
    { tiebreak: ['detachment_id', 'shift'] }) // the table has no id column: its PK keeps paging stable
    return rows.map((r) => `${r.detachment_id}:${r.shift}`)
  } catch (error) {
    console.error('[dq-fix-context] asked-claims read failed', { error })
    return []
  }
}

export async function loadDqFixContext(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  supabase: any,
  config: ClientShiftConfig,
  dq: DqItem[],
  today: string,
  /** Service-role client for the "already asked this week" read. Omit it (the bulk-send action does) to skip the read. */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  claimsClient?: any,
): Promise<DqFixContext> {
  const detIds = [...new Set(dq.map((i) => i.detId))]
  const dashboardPath = `${config.routeBase}/dashboard`
  if (detIds.length === 0) return { fixes: {}, driftingStores: {}, backfill: {}, today }
  // EVIDENCE_LOOKBACK_DAYS calendar days INCLUSIVE of today: today − 44 … today
  // (subtracting the full 45 would read a 46th day).
  const sinceUtc = phtDayBoundsUtc(addDaysPHT(today, -(EVIDENCE_LOOKBACK_DAYS - 1))).gteUtc

  const [dets, idofs, slots, soundoffs] = await Promise.all([
    selectAllInChunks<DetRow>(detIds, (chunk) =>
      supabase.from('detachments')
        .select('id, name, status, ds_count, ns_count, start_date, duty_ds_start, duty_ds_end, duty_ns_start, duty_ns_end, shift_cutoff_time')
        .in('id', chunk)),
    selectAllInChunks<IdofEntry & { detachment_id: string }>(detIds, (chunk) =>
      supabase.from('idof_entries').select('*').in('detachment_id', chunk)),
    selectAllInChunks<{ id: string; detachment_id: string; slot_number: number }>(detIds, (chunk) =>
      supabase.from('branch_guard_slots').select('id, detachment_id, slot_number').in('detachment_id', chunk)),
    selectAllInChunks<SoundoffEvidenceRow & { id: string }>(detIds, (chunk) =>
      supabase.from('guard_soundoffs')
        .select('id, detachment_id, shift, type, submitted_at, filed_on_behalf')
        .in('detachment_id', chunk)
        .is('deleted_at', null)
        .gte('submitted_at', sinceUtc)),
  ])

  const askedKeys = claimsClient
    ? await loadAskedKeys(claimsClient, [...new Set(dq.filter((i) => i.kind === 'idof_no_window').map((i) => i.detId))], today)
    : undefined
  return buildDqFixContext({ dq, dets, idofs, slots, soundoffs, today, dashboardPath, dayOnly: config.dayOnly, askedKeys })
}
