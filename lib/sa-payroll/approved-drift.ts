// lib/sa-payroll/approved-drift.ts
//
// Post-approval drift: an APPROVED DMC whose ledger fingerprint today differs from the `approved_fingerprint` stored
// when it was approved. It is the backstop the spec names for (a) the milliseconds between the approve re-check and
// the approve commit and (b) any edit made after approval.
//
// Same machinery as the approve path: the strict ledger loader (`loadStrictLedgersForPairs`, service role; ANY failed
// read throws) and `judgeApproval` (fingerprint AND the bucket-hours cross-check), pointed at approved_fingerprint.
//
// BOUND: candidates are only the approved DMCs among the rows `loadComplianceInputs` already read — windows starting
// in the 12 finished periods + the current one, so at most roster (~30) × 13 DMCs. That is ONE chunked
// `sa_payroll_dmcs` read by id and ONE `loadStrictLedgersForPairs` call (one padded union window of about 6.5
// months). With nothing approved in scope it costs NOTHING and needs no service-role key. A short per-process cache
// (same pattern as lib/notifications/bell-cache.ts) stops the dashboard re-running it on every render.
//
// DAY CHECK (approved-day-drift.ts, same scope and same chunked service-role read): the ledger fingerprint cannot see a finding / rating / visit that moves
// no hours, so every day the APPROVER ticked is also re-hashed with the inputs the approve gate used. A DMC drifts on the ledger OR on >= 1 day. Cost and
// the unverifiable / legacy classification are documented in approved-day-drift.ts.
//
// A failed read is UNKNOWN: `unavailable`, never "no drift".

import 'server-only'
import type { SupabaseClient } from '@supabase/supabase-js'
import type { AnomalyItem } from '@/lib/dashboard/anomalies/types'
import { selectAllInChunks } from '@/lib/supabase/chunked-in'
import { judgeApproval, type DmcForCheck } from './approval-check'
import { loadStrictLedgersForPairs, saLedgerPairKey, type StrictPairLedger } from './ledger-batch'
import { buildDayVisits, clipDayRowsToPeriod } from './day-data'
import {
  classifyApproverTicks, changedDaysOf, dayFetchBoundsFor, loadApprovedDayTicks, loadDayRowsBySa,
  type DayUnverifiableReason, type DayTickRow,
} from './approved-day-drift'
import { dayLabel } from './day-review-check'
import { saPayrollDayHref } from './hrefs'
import { LEDGER_FINGERPRINT_VERSION } from './ledger-fingerprint'
import { SA_PAYROLL_ADMIN_PATH, SA_INCOMPLETE_DRILL_PATH } from './anomaly-paths'
import type { DmcRowWithReview } from './compliance-inputs'
import type { SaPeriod } from './periods'

export type DriftVerdict =
  | { kind: 'ok' }
  | { kind: 'drifted'; storedHours: number; currentHours: number }
  | { kind: 'legacy' }       // cannot be change-checked (no approved_fingerprint / older fingerprint version): NOT drift
  | { kind: 'unavailable' }

export function judgeDrift(
  dmc: DmcForCheck & { approved_fingerprint: string | null },
  current: StrictPairLedger | undefined,
): DriftVerdict {
  if (!dmc.approved_fingerprint || dmc.fingerprint_version !== LEDGER_FINGERPRINT_VERSION) return { kind: 'legacy' }
  // Reuse the approve path's judge unchanged: it compares `source_fingerprint`, so hand it approved_fingerprint there.
  const v = judgeApproval({ ...dmc, source_fingerprint: dmc.approved_fingerprint }, current)
  if (v.kind === 'match') return { kind: 'ok' }
  if (v.kind === 'changed') return { kind: 'drifted', storedHours: v.storedHours, currentHours: v.currentHours }
  return v.kind === 'legacy' ? { kind: 'legacy' } : { kind: 'unavailable' }
}

export type DriftedDmc = {
  dmcId: string; saId: string; periodCode: string; periodStart: string; periodEnd: string
  /** Equal when only days changed. */
  storedHours: number; currentHours: number
  /** The ledger fingerprint (or the bucket hours) no longer matches what was approved. */
  ledgerChanged: boolean
  /** PHT dates (ascending) the approver ticked whose day content changed after approval; [] when only the ledger changed. */
  changedDays: string[]
}
/** An approved payroll whose days cannot be re-checked even though it was approved under the day rule. */
export type DayUnverifiable = { dmcId: string; saId: string; periodCode: string; reason: DayUnverifiableReason }
export type DriftScan =
  | {
      status: 'ok'; drifted: DriftedDmc[]; legacyCount: number; checked: number
      /** DMCs whose ticked days were re-hashed. */
      dayChecked: number
      /** Approved before the day rule (or with nothing day-checkable left): counted, never drift. */
      dayLegacyCount: number
      /** Approved under the day rule but the approver's own ticks cannot be identified: listed with the reason, never inferred. */
      dayUnverifiableCount: number
      dayUnverifiable: DayUnverifiable[]
    }
  | { status: 'unavailable' }

type ApprovedWindow = { id: string; sa_id: string; period_start: string; period_end: string }
type StoredDmc = Omit<DmcForCheck, 'period_start' | 'period_end'> & { review_status: string; approved_fingerprint: string | null; reviewer_id: string | null }

/** Approved DMCs (by the queue view) with a window. `payroll_period_id` is NOT NULL, so a view row without dates means
 *  the period join failed: that DMC is UNKNOWN (counted in `unlocated`), never silently skipped. */
export function approvedWindows(dmcRows: DmcRowWithReview[]): { windows: ApprovedWindow[]; unlocated: number } {
  const windows: ApprovedWindow[] = []
  let unlocated = 0
  for (const d of dmcRows) {
    if (d.review_status !== 'approved') continue
    if (d.period_start && d.period_end) windows.push({ id: d.id, sa_id: d.sa_id, period_start: d.period_start, period_end: d.period_end })
    else unlocated += 1
  }
  return { windows, unlocated }
}

/** `admin` = the service-role client (or null when none is configured). Nothing approved → no client is touched. */
export async function scanApprovedDrift(
  admin: SupabaseClient | null,
  a: { dmcRows: DmcRowWithReview[]; periods: SaPeriod[] },
): Promise<DriftScan> {
  const { windows: approved, unlocated } = approvedWindows(a.dmcRows)
  if (approved.length === 0 && unlocated === 0) return { status: 'ok', drifted: [], legacyCount: 0, checked: 0, dayChecked: 0, dayLegacyCount: 0, dayUnverifiableCount: 0, dayUnverifiable: [] }
  if (!admin || unlocated > 0) return { status: 'unavailable' }

  let rows: StoredDmc[]
  try {
    rows = await selectAllInChunks<StoredDmc>(approved.map((w) => w.id), (chunk) =>
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (admin as any).from('sa_payroll_dmcs')
        .select('id, sa_id, reviewer_id, review_status, source_fingerprint, approved_fingerprint, fingerprint_version, total_mcdo_hours, total_operation_hours, total_admin_hours')
        .in('id', chunk))
  } catch (e) {
    console.error('[sa-payroll] approved-drift check unavailable: DMC read failed', e)
    return { status: 'unavailable' }
  }
  const byId = new Map(rows.map((r) => [r.id, r]))
  // A viewed DMC that the service-role read cannot return (hard delete / race) is unknown, not clean. This makes the
  // whole drift half unavailable for one request; the next render retries.
  if (approved.some((w) => !byId.has(w.id))) return { status: 'unavailable' }

  // Re-check the status on the row we actually read: a send-back between the two reads nulls approved_fingerprint,
  // and must not be mistaken for a legacy approval.
  const live = approved.map((w) => ({ w, d: byId.get(w.id)! })).filter(({ d }) => d.review_status === 'approved')
  const checkable = live.filter(({ d }) => d.approved_fingerprint && d.fingerprint_version === LEDGER_FINGERPRINT_VERSION)
  let legacyCount = live.length - checkable.length

  // Ticks for EVERY live approved DMC (one paged read, concurrent with the strict ledger load): an unverifiable approval is reported whether or not its
  // ledger is checkable. Any failed page makes the whole scan unavailable.
  const loadTicks = async (): Promise<Map<string, DayTickRow[]>> => loadApprovedDayTicks(admin, live.map(({ w }) => w.id))
  const loadLedgers = async (): Promise<Map<string, StrictPairLedger>> => checkable.length === 0
    ? new Map()
    : loadStrictLedgersForPairs(admin, checkable.map(({ w }) => ({ saId: w.sa_id, periodStart: w.period_start, periodEnd: w.period_end })))
  let ledgers: Map<string, StrictPairLedger>
  let ticksByDmc: Map<string, DayTickRow[]>
  try {
    ;[ledgers, ticksByDmc] = await Promise.all([loadLedgers(), loadTicks()])
  } catch (e) {
    console.error('[sa-payroll] approved-drift check unavailable: strict ledger or day reviews failed', e)
    return { status: 'unavailable' }
  }

  // Period code by WINDOW (the canonical list carries one row per window; a DMC on the twin row has the same dates).
  const codeByWindow = new Map(a.periods.map((p) => [`${p.start_date}|${p.end_date}`, p.period_code]))
  const codeOf = (w: ApprovedWindow) => codeByWindow.get(`${w.period_start}|${w.period_end}`) ?? w.period_start

  // Day classification (pure, no I/O): which approved DMCs have approver ticks to re-hash.
  let dayLegacyCount = 0
  const dayUnverifiable: DayUnverifiable[] = []
  const checkableIds = new Set(checkable.map(({ w }) => w.id))
  const dayTargets = new Map<string, { w: ApprovedWindow; ticks: DayTickRow[] }>()
  for (const { w, d } of live) {
    const c = classifyApproverTicks({ reviewerId: d.reviewer_id ?? null, periodStart: w.period_start, periodEnd: w.period_end, ticks: ticksByDmc.get(w.id) ?? [] })
    if (c.kind === 'unverifiable') dayUnverifiable.push({ dmcId: w.id, saId: w.sa_id, periodCode: codeOf(w), reason: c.reason })
    else if (c.kind === 'legacy' || !checkableIds.has(w.id)) dayLegacyCount += 1   // no ledger to hash against = cannot be day-checked either
    else dayTargets.set(w.id, { w, ticks: c.ticks })
  }

  // Any throw in the day section (bounds, clip, hash) is UNKNOWN: the whole scan is unavailable, never a rejected promise.
  const drifted: DriftedDmc[] = []
  let dayChecked = 0
  try {
    // ONE visit read per SA over the union of its day-checkable DMCs' windows; each DMC is clipped to its own period afterwards.
    const windowsBySa = new Map<string, Array<{ periodStart: string; periodEnd: string }>>()
    for (const { w } of dayTargets.values()) {
      const list = windowsBySa.get(w.sa_id) ?? []
      list.push({ periodStart: w.period_start, periodEnd: w.period_end })
      windowsBySa.set(w.sa_id, list)
    }
    const rowsBySa = windowsBySa.size === 0
      ? { ok: true as const, rowsBySa: new Map() }
      : await loadDayRowsBySa(admin, new Map([...windowsBySa].map(([saId, ws]) => [saId, dayFetchBoundsFor(ws)])))
    if (!rowsBySa.ok) return { status: 'unavailable' }

    for (const { w, d } of checkable) {
      const key = saLedgerPairKey({ saId: w.sa_id, periodStart: w.period_start, periodEnd: w.period_end })
      const current = ledgers.get(key)
      const v = judgeDrift({ ...d, period_start: w.period_start, period_end: w.period_end }, current)
      if (v.kind === 'unavailable') return { status: 'unavailable' }
      // Unreachable for a `checkable` DMC (same approved_fingerprint + version guards as judgeDrift's own); kept so a future guard drift is still counted, never lost.
      if (v.kind === 'legacy') { legacyCount += 1; if (dayTargets.has(w.id)) dayLegacyCount += 1; continue }

      let changedDays: string[] = []
      const target = dayTargets.get(w.id)
      if (target) {
        const rows = rowsBySa.rowsBySa.get(w.sa_id)
        if (!current || !rows) return { status: 'unavailable' }
        // Byte-identical to what the approve gate hashed: the DMC's own clipped rows through the same buildDayVisits.
        const byDay = buildDayVisits(clipDayRowsToPeriod(rows, w.period_start, w.period_end), w.period_start, w.period_end)
        changedDays = changedDaysOf(target.ticks, current.summary, byDay)
        dayChecked += 1
      }
      if (v.kind === 'drifted' || changedDays.length > 0) {
        const stored = Math.round((Number(d.total_mcdo_hours ?? 0) + Number(d.total_operation_hours ?? 0) + Number(d.total_admin_hours ?? 0)) * 100) / 100
        drifted.push({
          dmcId: w.id, saId: w.sa_id, periodCode: codeOf(w), periodStart: w.period_start, periodEnd: w.period_end,
          storedHours: v.kind === 'drifted' ? v.storedHours : stored, currentHours: v.kind === 'drifted' ? v.currentHours : stored,
          ledgerChanged: v.kind === 'drifted', changedDays,
        })
      }
    }
  } catch (e) {
    console.error('[sa-payroll] approved-drift check unavailable: day check failed', e)
    return { status: 'unavailable' }
  }
  drifted.sort((x, y) => x.periodStart.localeCompare(y.periodStart) || x.dmcId.localeCompare(y.dmcId))
  dayUnverifiable.sort((x, y) => x.periodCode.localeCompare(y.periodCode) || x.dmcId.localeCompare(y.dmcId))
  return {
    status: 'ok', drifted, legacyCount, checked: checkable.length,
    dayChecked, dayLegacyCount, dayUnverifiableCount: dayUnverifiable.length, dayUnverifiable,
  }
}

// ── Short-TTL per-process cache (pattern: lib/notifications/bell-cache.ts) ───────────────────────────────────────
// Post-gate only (the caller has already passed canUseSaPayrollAdmin), keyed on the exact approved set so a status
// change misses, `ok` results only (a failure is retried next render), in-flight sharing for bursts. Staleness: a drift
// shows on the card up to TTL late — it is a backstop, not a gate. The key does not include the approver or the ticks: ticks are frozen WHILE a DMC is
// approved (sa_payroll_apply_day_reviews refuses a non-pending DMC), but a send-back + re-tick + re-approve (same or another approver) inside the TTL
// can show the PREVIOUS verdict for <= 60 s. Accepted and documented, not engineered around; `fresh` (the drill page) bypasses. No other cache exists in
// lib/ (no unstable_cache).
const TTL_MS = 60_000
const MAX_ENTRIES = 20
type CacheEntry = { scan?: DriftScan; inFlight?: Promise<DriftScan>; expiresAt: number }
const cache = new Map<string, CacheEntry>()

/** Test-only. */
export function resetApprovedDriftCache(): void { cache.clear() }

export async function scanApprovedDriftCached(
  admin: SupabaseClient | null,
  a: { dmcRows: DmcRowWithReview[]; periods: SaPeriod[] },
  nowMs: number,
  opts: { fresh?: boolean } = {},
): Promise<DriftScan> {
  const { windows, unlocated } = approvedWindows(a.dmcRows)
  if (windows.length === 0 || unlocated > 0) return scanApprovedDrift(admin, a)   // the zero-cost / unknown paths are not worth caching
  const key = windows.map((w) => `${w.id}|${w.sa_id}|${w.period_start}|${w.period_end}`).sort().join(',')
  const hit = cache.get(key)
  if (!opts.fresh && hit) {
    // An in-flight scan is shared only while its entry is still inside the TTL: a hung strict-ledger fetch must not pin
    // every later render to a dead promise (the card would stay unavailable until the fetch finally dies).
    if (hit.inFlight && hit.expiresAt > nowMs) return hit.inFlight
    if (hit.scan && hit.expiresAt > nowMs) return hit.scan
  }
  const inFlight = scanApprovedDrift(admin, a)
  cache.set(key, { inFlight, expiresAt: nowMs + TTL_MS })
  // Write or delete ONLY while the map still holds THIS call's entry: an older scan settling late must not overwrite or
  // evict what a `fresh` call (or a newer scan) stored in the meantime.
  const isMine = () => cache.get(key)?.inFlight === inFlight
  try {
    const scan = await inFlight
    if (isMine()) {
      if (scan.status === 'ok') cache.set(key, { scan, expiresAt: nowMs + TTL_MS })
      else cache.delete(key)
      while (cache.size > MAX_ENTRIES) { const oldest = cache.keys().next(); if (oldest.done) break; cache.delete(oldest.value) }
    }
    return scan
  } catch (e) {
    if (isMine()) cache.delete(key)
    throw e
  }
}

// ── Systemic collapse ──────────────────────────────────────────────────────────────────────────────────────────────
// A payroll-settings change moves the ledger of EVERY approved DMC. Settings are not stored per DMC, so two proxies.
export const DRIFT_COLLAPSE_AT = 10
export const DRIFT_ALL_MIN = 5
/** Counts ONLY ledger-changed DMCs: a settings change moves the ledger, never one edited finding, so five day-only DMCs are not "likely a settings change". */
export function isSystemicDrift(scan: Extract<DriftScan, { status: 'ok' }>): boolean {
  const n = scan.drifted.filter((d) => d.ledgerChanged).length
  return n > DRIFT_COLLAPSE_AT || (n > 0 && scan.checked >= DRIFT_ALL_MIN && n === scan.checked)
}

const hours = (n: number) => `${n.toFixed(1)}h`

/** "Nov 3, Nov 5" — at most 3 dates, then "+N more". */
function changedDaysText(days: string[]): string {
  const shown = days.slice(0, 3).map(dayLabel).join(', ')
  return days.length > 3 ? `${shown} +${days.length - 3} more` : shown
}

function driftSubText(d: DriftedDmc): string {
  if (!d.ledgerChanged) return `Approved payroll: days changed after approval: ${d.periodCode} — ${changedDaysText(d.changedDays)}`
  const base = `Approved payroll changed after approval: ${d.periodCode} (${
    d.storedHours === d.currentHours ? `total still ${hours(d.currentHours)}` : `${hours(d.storedHours)} → ${hours(d.currentHours)}`})`
  return d.changedDays.length > 0 ? `${base} · days changed: ${changedDaysText(d.changedDays)}` : base
}

export function driftItems(drifted: DriftedDmc[], nameBySa: Map<string, string>, opts: { collapse?: boolean } = {}): AnomalyItem[] {
  if (drifted.length === 0) return []
  // The collapse folds only the ledger-changed items (the settings-change proxy); day-only items always stay listed.
  const ledgerOnes = opts.collapse ? drifted.filter((d) => d.ledgerChanged) : []
  const listed = opts.collapse ? drifted.filter((d) => !d.ledgerChanged) : drifted
  const collapsed: AnomalyItem[] = ledgerOnes.length === 0 ? [] : [{
    id: 'drift:systemic', name: 'Approved payrolls',
    subText: `${ledgerOnes.length} approved DMCs changed after approval — likely a settings change or a data correction`,
    href: SA_INCOMPLETE_DRILL_PATH, severity: 'danger',
  }]
  return [...collapsed, ...listed.map((d) => ({
    id: `drift:${d.dmcId}`,
    name: nameBySa.get(d.saId) ?? '(unknown SA)',
    subText: driftSubText(d),
    // Exactly one changed day and no ledger change: straight to that day; otherwise the DMC page.
    href: !d.ledgerChanged && d.changedDays.length === 1 ? saPayrollDayHref(d.dmcId, d.changedDays[0]) : `${SA_PAYROLL_ADMIN_PATH}/${d.dmcId}`,
    severity: 'danger' as const,
  }))]
}
