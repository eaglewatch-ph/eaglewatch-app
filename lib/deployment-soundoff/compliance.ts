// lib/deployment-soundoff/compliance.ts
//
// Per-guard / per-detachment arrival compliance over a rolling window, derived
// LIVE from getArrivalObligations (the existing reader — kill-switch +
// enabled-detachment scoping + the pure deriveArrivalState live there). No
// materialized table. Pure aggregation helpers are exported + unit-tested; the
// window reader is covered by live smoke. Feeds the Arrival Compliance view
// (#11 chronic offenders + the per-detachment summary) and the employee-profile
// arrival record card.

import { getArrivalObligations, type ArrivalObligationRow } from '@/lib/deployment-soundoff/read'
import type { ArrivalShift } from '@/lib/deployment-soundoff/arrival-status'
import { isArrivalSoundoffGloballyEnabled } from '@/lib/deployment-soundoff/enabled'
import { createAdminClient } from '@/lib/supabase/admin'
import { resolveChronicThreshold, ARRIVAL_CHRONIC_KEYS } from '@/lib/deployment-soundoff/settings'
import { getClaimedMovementIds } from '@/lib/deployment-soundoff/escalations'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'

export type ArrivalMiss = {
  movementId: string
  effectiveDate: string
  shift: ArrivalShift | null
  deadline: string
  acknowledgedAt: string
}
export type ArrivalLate = {
  movementId: string
  effectiveDate: string
  shift: ArrivalShift | null
  minutesLate: number
}

export type GuardArrivalAggregate = {
  guardId: string
  guardName: string
  guardCode: string | null
  detachmentId: string | null
  detachmentName: string | null
  total: number // settled obligations (missed + late + onTime); pending and unrecorded arrivals excluded
  onTime: number
  missed: ArrivalMiss[]
  late: ArrivalLate[]
  lastMissedDate: string | null
}

/** Reduce already-derived obligation rows into per-(guard, detachment)
 *  aggregates. Pure. 'pending' rows (not yet due) are skipped — they're
 *  in-flight, not a settled outcome. */
export function aggregateArrivalCompliance(rows: ArrivalObligationRow[]): GuardArrivalAggregate[] {
  const byKey = new Map<string, GuardArrivalAggregate>()
  for (const r of rows) {
    const st = r.status.state
    // Nor is an arrival nobody recorded (arrival-status.ts): neither on time nor late, so it stays out of the rates.
    if (st === 'pending' || r.status.arrivalUnrecorded) continue
    const key = `${r.guardId}|${r.detachmentId ?? ''}`
    let g = byKey.get(key)
    if (!g) {
      g = {
        guardId: r.guardId, guardName: r.guardName, guardCode: r.guardCode,
        detachmentId: r.detachmentId, detachmentName: r.detachmentName,
        total: 0, onTime: 0, missed: [], late: [], lastMissedDate: null,
      }
      byKey.set(key, g)
    }
    g.total += 1
    if (st === 'overdue') {
      g.missed.push({
        movementId: r.movementId, effectiveDate: r.effectiveDate, shift: r.shift,
        deadline: r.status.deadline, acknowledgedAt: r.acknowledgedAt,
      })
      if (!g.lastMissedDate || r.effectiveDate > g.lastMissedDate) g.lastMissedDate = r.effectiveDate
    } else if (st === 'confirmed' && r.status.late) {
      g.late.push({
        movementId: r.movementId, effectiveDate: r.effectiveDate, shift: r.shift,
        minutesLate: r.status.minutesLate ?? 0,
      })
    } else {
      g.onTime += 1 // confirmed && !late
    }
  }
  return Array.from(byKey.values()).sort(
    (a, b) => b.missed.length - a.missed.length || (a.guardName || '').localeCompare(b.guardName || ''),
  )
}

export type ChronicOffender = GuardArrivalAggregate & {
  /** Missed obligations NOT already claimed by a filed case — what a new case charges. */
  unclaimedMissed: ArrivalMiss[]
}

/** Filter aggregates to chronic offenders: >= missedThreshold UN-CLAIMED misses.
 *  Pure. claimedMovementIds = movement_ids already charged by a filed escalation. */
export function computeChronicOffenders(
  aggregates: GuardArrivalAggregate[],
  opts: { missedThreshold: number; claimedMovementIds: ReadonlySet<string> },
): ChronicOffender[] {
  const out: ChronicOffender[] = []
  for (const g of aggregates) {
    const unclaimedMissed = g.missed.filter((m) => !opts.claimedMovementIds.has(m.movementId))
    if (unclaimedMissed.length >= opts.missedThreshold) out.push({ ...g, unclaimedMissed })
  }
  return out.sort(
    (a, b) => b.unclaimedMissed.length - a.unclaimedMissed.length || (a.guardName || '').localeCompare(b.guardName || ''),
  )
}

export type DetachmentCompliance = {
  detachmentId: string
  detachmentName: string | null
  totalObligations: number
  missedCount: number
  lateCount: number
  onTimeCount: number
  missedRate: number // 0..1
  lateRate: number
  chronicGuardCount: number
}

/** Per-detachment roll-up. Pure. Pass the chronic offenders to count chronic
 *  guards per detachment (else 0). */
export function summarizeDetachmentCompliance(
  aggregates: GuardArrivalAggregate[],
  chronic: ChronicOffender[] = [],
): DetachmentCompliance[] {
  const byDet = new Map<string, DetachmentCompliance>()
  for (const g of aggregates) {
    if (!g.detachmentId) continue
    let d = byDet.get(g.detachmentId)
    if (!d) {
      d = {
        detachmentId: g.detachmentId, detachmentName: g.detachmentName,
        totalObligations: 0, missedCount: 0, lateCount: 0, onTimeCount: 0,
        missedRate: 0, lateRate: 0, chronicGuardCount: 0,
      }
      byDet.set(g.detachmentId, d)
    }
    d.totalObligations += g.total
    d.missedCount += g.missed.length
    d.lateCount += g.late.length
    d.onTimeCount += g.onTime
  }
  for (const c of chronic) {
    if (!c.detachmentId) continue
    const d = byDet.get(c.detachmentId)
    if (d) d.chronicGuardCount += 1
  }
  for (const d of byDet.values()) {
    d.missedRate = d.totalObligations > 0 ? d.missedCount / d.totalObligations : 0
    d.lateRate = d.totalObligations > 0 ? d.lateCount / d.totalObligations : 0
  }
  return Array.from(byDet.values()).sort((a, b) => b.missedRate - a.missedRate || b.missedCount - a.missedCount)
}

/** Inclusive [from, to] PHT date window for a rolling N-day lookback ending today. */
export function arrivalWindowRange(windowDays: number, today: string): { from: string; to: string } {
  const [y, m, d] = today.split('-').map(Number)
  const end = new Date(Date.UTC(y, m - 1, d))
  const start = new Date(end.getTime() - (windowDays - 1) * 86_400_000)
  return { from: start.toISOString().slice(0, 10), to: today }
}

// --- DB reader (live-smoke covered) ---

/** Load + aggregate arrival compliance over the rolling window for enabled
 *  detachments (optionally scoped, or a single guard). Inherits the kill-switch
 *  + enabled-detachment scoping from getArrivalObligations (returns [] when dark).
 *  No page/pageSize → every settled obligation in the window is returned. */
export async function getArrivalComplianceForWindow(opts: {
  detachmentIds?: string[] | null
  guardId?: string
  windowDays: number
  today?: string
}): Promise<GuardArrivalAggregate[]> {
  const today = opts.today ?? getRequestTodayPHT()
  const { from, to } = arrivalWindowRange(opts.windowDays, today)
  const { rows } = await getArrivalObligations({
    detachmentIds: opts.detachmentIds ?? null,
    guardId: opts.guardId,
    dateFrom: from,
    dateTo: to,
  })
  return aggregateArrivalCompliance(rows)
}

/**
 * Arrival compliance summary for ONE detachment — the missed-rate % + chronic
 * guard count over the owner-tunable rolling window. Used by the detachment
 * health card as a second arrival KPI cell (beside the overdue-today count).
 *
 * Returns `null` (the caller HIDES the KPI) when the feature is dark globally OR
 * the detachment isn't arrival-enabled — mirrors the null-hides contract of
 * `getArrivalOverdueTodayForDetachment`.
 */
export async function getArrivalComplianceCellForDetachment(
  detachmentId: string,
): Promise<{ missedPct: number; chronicGuardCount: number } | null> {
  if (!isArrivalSoundoffGloballyEnabled()) return null
  const admin = createAdminClient()
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: det, error: detErr } = await (admin as any)
    .from('detachments').select('is_arrival_soundoff_enabled').eq('id', detachmentId).maybeSingle()
  if (detErr) throw new Error('Arrival compliance cell read failed (detachment)')
  if (det?.is_arrival_soundoff_enabled !== true) return null

  // Resolve the owner-tunable chronic threshold from app_settings.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: settingRows, error: settingsErr, status: settingsStatus } = await (admin as any).from('app_settings').select('key, value')
    .in('key', [ARRIVAL_CHRONIC_KEYS.missedThreshold, ARRIVAL_CHRONIC_KEYS.windowDays])
  // Like the detachment read above: a failed read throws (the card's caller shows no cell) instead of using default thresholds as if they were the owner's.
  if (settingsErr || settingsStatus === 0) throw new Error('Arrival compliance cell read failed (settings)')
  const { missedThreshold, windowDays } = resolveChronicThreshold(
    (settingRows ?? []) as { key: string; value: string }[],
  )

  const today = getRequestTodayPHT()
  const { from } = arrivalWindowRange(windowDays, today)

  // Load compliance aggregates + claimed movement ids in parallel.
  const [aggregates, claimed] = await Promise.all([
    getArrivalComplianceForWindow({ detachmentIds: [detachmentId], windowDays, today }),
    getClaimedMovementIds(from),
  ])

  const chronic = computeChronicOffenders(aggregates, { missedThreshold, claimedMovementIds: claimed })
  const [summary] = summarizeDetachmentCompliance(aggregates, chronic)
  if (!summary) return { missedPct: 0, chronicGuardCount: 0 }
  return {
    missedPct: Math.round(summary.missedRate * 100),
    chronicGuardCount: summary.chronicGuardCount,
  }
}
