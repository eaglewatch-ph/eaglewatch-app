import type { AnomalyRule, AnomalyResult, AnomalyItem } from '../types'
import type { Severity } from '../thresholds'
import type { IdofEntry } from '@/types/master-lists'
import { DETACHMENT_ACTIVE_STATUSES } from '@/lib/detachment-statuses'
import { countLedgerForStore, hasLiveRequirement, idofCoversStore, type SavedCountStore } from '@/app/dashboard/admin/master-lists/stores/duty-utils'
import { selectAllInChunks } from '@/lib/supabase/chunked-in'
import { readDetachmentsIdNameStatus, readTodaySoundoffs } from '../shared-reads'

// Columns hasLiveRequirement reads: grouping key, post type, ledger sign, effective window and the weekday counts.
const IDOF_COLUMNS =
  'detachment_id, post_type, request_type, start_date, end_date, ' +
  'sun_ds_count, mon_ds_count, tue_ds_count, wed_ds_count, thu_ds_count, fri_ds_count, sat_ds_count, ' +
  'sun_ns_count, mon_ns_count, tue_ns_count, wed_ns_count, thu_ns_count, fri_ns_count, sat_ns_count'

/**
 * `terminated` — the store's status is not active.
 * `no_idof`    — active, but not a single IDOF row on file and no saved guard count
 *                (typical of a store created from the app before set-up finished).
 * `idof_zero`  — active, rows exist, but the count ledger nets to ≤ 0 headcount this
 *                week — e.g. a reduction filed as a `decrease` on top of an
 *                already end-dated row (McDo Hilario, 2026-08 → hidden a month).
 */
export type HiddenReason = 'terminated' | 'no_idof' | 'idof_zero'

const REASON_TEXT: Record<HiddenReason, string> = {
  terminated: 'terminated store',
  no_idof: 'no IDOF on file',
  idof_zero: 'IDOF nets to zero',
}

/**
 * Pure: returns the detachments (with reason) that had a sound-off today but
 * the sound-off grid would NOT render. The grid's rule is "active status AND a
 * net-positive authorized requirement this week" (`hasLiveRequirement`) — NOT
 * "an IDOF row exists" — so this mirrors it exactly:
 *   `liveIdofDetIds` = detachments whose ledger nets > 0 (rendered → excluded)
 *   `idofRowDetIds`  = detachments with ANY row (separates no_idof / idof_zero)
 */
export function hiddenSoundoffDetachments(
  soundoffDetIds: string[],
  statusById: Map<string, string | null>,
  idofRowDetIds: Set<string>,
  liveIdofDetIds: Set<string>,
): { detachmentId: string; reason: HiddenReason }[] {
  const activeSet = new Set<string>(DETACHMENT_ACTIVE_STATUSES)
  const isActive = (s: string | null | undefined) => !!s && activeSet.has(s)
  const out: { detachmentId: string; reason: HiddenReason }[] = []
  for (const id of new Set(soundoffDetIds)) {
    const status = statusById.get(id) ?? null
    if (!isActive(status)) { out.push({ detachmentId: id, reason: 'terminated' }); continue }
    if (liveIdofDetIds.has(id)) continue
    out.push({ detachmentId: id, reason: idofRowDetIds.has(id) ? 'idof_zero' : 'no_idof' })
  }
  return out
}

/** Pure: which of `detIds` net to a positive authorized headcount on some day
 *  of the week containing `today`, given their IDOF rows grouped by detachment. */
export function liveIdofDetachments(
  detIds: Iterable<string>,
  idofsByDet: Map<string, IdofEntry[]>,
  today: string,
  savedByDet: Map<string, SavedCountStore> = new Map(),
): Set<string> {
  const live = new Set<string>()
  for (const id of detIds) {
    const rows = idofsByDet.get(id) ?? []
    const store = savedByDet.get(id)
    // (a) the IDOF read has no date filter, so idofCoversStore(rows) is the whole-store answer. Same live test as the grid.
    const ledger = store ? countLedgerForStore(rows, store, idofCoversStore(rows)) : rows
    if (hasLiveRequirement(ledger, today)) live.add(id)
  }
  return live
}

// ---------------------------------------------------------------------------
// AnomalyRule
// ---------------------------------------------------------------------------

const EMPTY_OK: AnomalyResult = {
  key: 'soundoffs-hidden-detachments',
  label: 'Sound-offs at hidden detachments',
  classification: 'deployment',
  count: 0,
  severity: 'ok',
  items: [],
  drillHref: '/dashboard/admin/anomalies/soundoffs-hidden-detachments',
}

const UNAVAILABLE: AnomalyResult = { ...EMPTY_OK, unavailable: true }

export const soundoffsHiddenRule: AnomalyRule = {
  key: 'soundoffs-hidden-detachments',
  label: 'Sound-offs at hidden detachments',
  classification: 'deployment',

  async compute({ supabase, today }): Promise<AnomalyResult> {
    // 1-2. Today's sound-offs (shared read: one row per sound-off, paged past the 1,000-row cap) and every
    //      detachment (shared read, no .in() to avoid the URL-length trap), in parallel.
    const [soundoffRes, detRes] = await Promise.all([
      readTodaySoundoffs(supabase, today),
      readDetachmentsIdNameStatus(supabase),
    ])
    if (soundoffRes.error) return UNAVAILABLE
    const rows = soundoffRes.data ?? []
    const soundoffDetIds = rows
      .map((r) => r.detachment_id)
      .filter((id): id is string => id !== null)

    if (soundoffDetIds.length === 0) return EMPTY_OK

    // Build per-detachment count map
    const countByDet = new Map<string, number>()
    for (const id of soundoffDetIds) {
      countByDet.set(id, (countByDet.get(id) ?? 0) + 1)
    }
    const distinctDetIds = [...countByDet.keys()]

    if (detRes.error) return UNAVAILABLE

    const detList: { id: string; name: string; status: string | null }[] = detRes.data ?? []
    const nameById = new Map<string, string>(detList.map((d) => [d.id, d.name]))
    const statusById = new Map<string, string | null>(detList.map((d) => [d.id, d.status]))

    // 4. Fetch the FULL IDOF ledger for today's sound-off detachments (chunked
    //    ≤50 ids per query, paged past the 1,000-row cap) — every row, not just
    //    presence, because the grid's visibility rule nets increase/decrease
    //    rows per weekday and a fully-reduced store still carries rows.
    //    A detachment that is not active is 'terminated' whatever its ledger says, so only the active ones need rows.
    const activeSet = new Set<string>(DETACHMENT_ACTIVE_STATUSES)
    const idofDetIds = distinctDetIds.filter((id) => {
      const status = statusById.get(id)
      return !!status && activeSet.has(status)
    })
    let idofRows: IdofEntry[]
    try {
      idofRows = await selectAllInChunks<IdofEntry>(idofDetIds, (chunk) =>
        (supabase as any).from('idof_entries').select(IDOF_COLUMNS).in('detachment_id', chunk),
      )
    } catch {
      return UNAVAILABLE
    }

    const idofsByDet = new Map<string, IdofEntry[]>()
    for (const r of idofRows) {
      if (!r.detachment_id) continue
      const list = idofsByDet.get(r.detachment_id)
      if (list) list.push(r)
      else idofsByDet.set(r.detachment_id, [r])
    }
    const idofRowDetIds = new Set<string>(idofsByDet.keys())
    // Saved counts: an active store no permanent IDOF covers is judged on its saved ds_count/ns_count, as the grid does.
    let savedRows: { id: string; ds_count: number | null; ns_count: number | null; start_date: string | null }[]
    try {
      savedRows = await selectAllInChunks<{ id: string; ds_count: number | null; ns_count: number | null; start_date: string | null }>(idofDetIds, (chunk) =>
        (supabase as any).from('detachments').select('id, ds_count, ns_count, start_date').in('id', chunk),
      )
    } catch {
      return UNAVAILABLE
    }
    const savedByDet = new Map<string, SavedCountStore>()
    for (const r of savedRows) {
      savedByDet.set(r.id, { id: r.id, ds_count: r.ds_count, ns_count: r.ns_count, status: statusById.get(r.id) ?? '', start_date: r.start_date })
    }
    const liveIdofDetIds = liveIdofDetachments(distinctDetIds, idofsByDet, today, savedByDet)

    // 5. Determine which detachments are hidden
    const hidden = hiddenSoundoffDetachments(soundoffDetIds, statusById, idofRowDetIds, liveIdofDetIds)

    if (hidden.length === 0) return EMPTY_OK

    // 6. Build items — each links straight to the store's IDOF tab, where the
    //    fix (encode / correct the ledger) actually happens.
    const items: AnomalyItem[] = hidden.map(({ detachmentId: id, reason }) => {
      const n = countByDet.get(id) ?? 1
      return {
        id,
        name: nameById.get(id) ?? 'Detachment',
        severity: reason === 'terminated' ? 'danger' : 'warn',
        subText: `${n} sound-off${n === 1 ? '' : 's'} today · ${REASON_TEXT[reason]}`,
        href: `/dashboard/admin/clients/detachments/${id}?tab=manhours`,
      }
    })

    items.sort((a, b) => a.name.localeCompare(b.name))

    // 7. Aggregate
    const count = items.length
    const severity: Severity = items.some((i) => i.severity === 'danger')
      ? 'danger'
      : count > 0
        ? 'warn'
        : 'ok'

    // 8. Return result
    return {
      key: 'soundoffs-hidden-detachments',
      label: 'Sound-offs at hidden detachments',
      classification: 'deployment',
      count,
      severity,
      items,
      drillHref: '/dashboard/admin/anomalies/soundoffs-hidden-detachments',
    }
  },
}
