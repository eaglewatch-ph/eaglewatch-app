// lib/sa-payroll/ledger-loader.ts
// Fetches the raw rows behind the SA payroll Duty Ledger (period ± 1 day so
// cutoff-edge sound-off pairs resolve), normalizes them into engine inputs,
// and returns both the computed LedgerSummary and the raw rows (the grid
// builder still paints cells from rows). All queries run in parallel.

import type { SupabaseClient } from '@supabase/supabase-js'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { createAdminClient, hasAdminClient } from '@/lib/supabase/admin'
import {
  buildDutyLedger,
  type ActivityBucket,
  type ActivityInput,
  type CoverupInput,
  type LedgerInput,
  type LedgerSettings,
  type LedgerSummary,
  type SoundoffInput,
} from './duty-ledger'
import { saFetchBounds, spWindowOr, withDetWindow } from './fetch-window'
import { visitSpan } from '@/lib/sa-inspections/visit-span'
import { detVisitSpan } from '@/lib/sa-inspections/det-visit'
import { LedgerUnavailableError } from './ledger-errors'
import { fingerprintLedger, LEDGER_FINGERPRINT_VERSION } from './ledger-fingerprint'
import { LEDGER_SELECTS } from './ledger-selects'
import { coverupScopeKey } from './coverup-reviews'
import { splitOnDutyNow } from './on-duty-now'
import { getSaPayrollLedgerSettings } from './settings'

export { LedgerUnavailableError } from './ledger-errors'

/** McDonald's → mcdo; any other detachment-linked work → operation; no detachment → admin. */
export function clientToBucket(clientName: string | null | undefined, hasDetachment: boolean): ActivityBucket {
  if (clientName && /mcdonald/i.test(clientName)) return 'mcdo'
  if (hasDetachment) return 'operation'
  return 'admin'
}

/* eslint-disable @typescript-eslint/no-explicit-any */
export type SaPayrollLedgerData = {
  summary: LedgerSummary
  settings: LedgerSettings
  rows: {
    sp: any[]        // merged McDo + PS SP inspections, tagged _client
    det: any[]       // merged McDo + PS DET inspections, tagged _client
    other: any[]     // sa_other_activities
    incidents: any[] // sa_critical_incidents
    soundoffs: any[] // sa_soundoffs (period ± 1 day)
  }
}

function coverupDeepLink(clientName: string | null, detachmentName: string, workDate: string): string | null {
  const params = `?periodStart=${workDate}&periodEnd=${workDate}&q=${encodeURIComponent(detachmentName)}`
  if (clientName && /mcdonald/i.test(clientName)) {
    return `/dashboard/reports/securityassistant/mcdonalds/dtr${params}`
  }
  if (clientName && /planet\s*sports/i.test(clientName)) {
    return `/dashboard/reports/securityassistant/planet-sports/dtr${params}`
  }
  return null
}

/** PHT wall date+time → UTC ISO. Accepts 'HH:MM' or 'HH:MM:SS'. */
function phtWallToIso(date: string, time: string): string {
  return new Date(`${date}T${time}+08:00`).toISOString()
}

/** Raw sa_soundoffs rows → engine inputs. Pure. */
export function normalizeSoundoffRows(rows: any[]): SoundoffInput[] {
  return rows.map((r) => ({
    id: r.id,
    submittedAt: r.submitted_at,
    type: r.type,
    status: r.status,
    shift: r.shift ?? null,
  }))
}

/** Timestamp-only rows: the record's own time_spent_mins (when a positive
 *  number) wins over the flat point-event credit → real interval [t, t+mins].
 *  Anything else → null (engine applies the credit setting). Pure. */
function pointEventEnd(startIso: string, timeSpentMins: unknown): string | null {
  const mins = Number(timeSpentMins)
  if (!Number.isFinite(mins) || mins <= 0) return null
  return new Date(Date.parse(startIso) + Math.round(mins) * 60_000).toISOString()
}

/** Raw activity rows (all four sources) → engine inputs. Pure. */
export function normalizeActivityRows(rows: {
  sp: any[]; det: any[]; other: any[]; incidents: any[]
}): ActivityInput[] {
  const activities: ActivityInput[] = []
  for (const r of rows.sp) {
    // Dated SP inspection (visit_date set): the typed visit span, [visit_date start_time, end_date end_time]
    // PHT, whenever the report was submitted. Credited in full to its START date by the engine (like Other
    // Activity). Fail CLOSED: a dated row whose span will not parse is skipped, never credited at submit time.
    if (r.visit_date != null) {
      const span = visitSpan(r)
      if (!span) {
        console.error('[sa-payroll] dated SP inspection has an invalid visit span - skipped', { id: r.id, table: 'sa_inspections_sp' })
        continue
      }
      activities.push({
        kind: 'inspection_sp',
        bucket: clientToBucket(r.detachments?.clients?.name, true),
        startAt: span.startIso,
        endAt: span.endIso,
      })
      continue
    }
    // Legacy SP inspection (no visit_date): [submitted_at − time_spent_mins, submitted_at],
    // ACTUAL minutes — no 60-min floor, no 3h cap. Missing value → 60.
    const mins = Math.max(0, Number(r.time_spent_mins ?? 60))
    const end = r.submitted_at as string
    const start = new Date(Date.parse(end) - mins * 60_000).toISOString()
    activities.push({
      kind: 'inspection_sp',
      bucket: clientToBucket(r.detachments?.clients?.name, true),
      startAt: start,
      endAt: end,
    })
  }
  for (const r of rows.det) {
    // Detachment inspection: the typed span [visit_date time_in, end_date time_out] PHT, credited in full to its START date (like a dated
    // SP visit). An undated row (visit_date NULL) earns nothing; a dated row whose span will not parse is skipped, never credited at submit time.
    if (r.visit_date == null) continue
    const span = detVisitSpan(r)
    if (!span) {
      console.error('[sa-payroll] dated det inspection has an invalid visit span - skipped', { id: r.id, table: 'sa_inspections_det' })
      continue
    }
    activities.push({
      kind: 'inspection_det',
      bucket: clientToBucket(r.detachments?.clients?.name, true),
      startAt: span.startIso,
      endAt: span.endIso,
    })
  }
  for (const r of rows.other) {
    const startDate = r.activity_date as string
    const endDate = (r.end_date as string | null) ?? startDate
    activities.push({
      kind: 'other_activity',
      bucket: clientToBucket(r.detachments?.clients?.name, !!r.detachment_id),
      startAt: phtWallToIso(startDate, String(r.time_in)),
      endAt: phtWallToIso(endDate, String(r.time_out)),
    })
  }
  for (const r of rows.incidents) {
    activities.push({
      kind: 'incident',
      bucket: clientToBucket(r.detachments?.clients?.name, !!r.detachment_id),
      startAt: r.incident_date,
      endAt: pointEventEnd(r.incident_date, r.time_spent_mins),
    })
  }
  return activities
}

/** Raw dtr_entries rows → cover-up inputs (skips placeholder rows). Pure. */
export function normalizeCoverupRows(rows: any[]): CoverupInput[] {
  return rows
    // only real rendered duty: skip absent/day_off/leave placeholder rows
    .filter((r) => r.time_in || Number(r.hours_worked ?? 0) > 0)
    .filter((r) => !['absent', 'day_off', 'leave'].includes(r.status ?? ''))
    .map((r) => {
      const detName = r.detachments?.name ?? 'Unknown detachment'
      const clientName = r.detachments?.clients?.name ?? null
      return {
        dtrEntryId: r.id,
        workDate: r.work_date,
        detachmentName: detName,
        clientName: clientName ?? '',
        shift: r.shift ?? null,
        timeIn: r.time_in ?? null,
        timeOut: r.time_out ?? null,
        hoursWorked: r.hours_worked !== null && r.hours_worked !== undefined ? Number(r.hours_worked) : null,
        deepLink: coverupDeepLink(clientName, detName, r.work_date),
        scopeKey: coverupScopeKey(r.detachment_id, r.store_id),
      }
    })
}

/** One source read. Non-strict = today's semantics (a failed read degrades to
 *  no rows, so the grid still renders). Strict = paged past PostgREST's 1000-row
 *  cap and THROWS on any error (Submit + approval re-check must never treat an
 *  unreadable source as zero). `build` must return a FRESH builder per call. */
async function readSource(label: string, build: () => any, strict: boolean): Promise<any[]> {
  if (!strict) {
    const res = await build()
    return (res?.data ?? []) as any[]
  }
  try {
    return await fetchAllRows<any>(build)
  } catch (e) {
    throw new LedgerUnavailableError(label, e)
  }
}

async function loadLedgerInput(
  supabase: SupabaseClient,
  params: { saId: string; periodStart: string; periodEnd: string },
  strict: boolean,
): Promise<{ input: LedgerInput; rows: SaPayrollLedgerData['rows'] }> {
  const { saId, periodStart, periodEnd } = params
  // ± 1-day fetch window — defined ONCE in fetch-window.ts (shared with
  // fetchSaBatchRows / sliceBatchRowsToPairWindow / the open-duty scan). Naive Z-bounds are the deprecated shape (CLAUDE.md
  // #5) but they are SAFE HERE and are deliberately left alone: the ±1-day pad
  // leaves 16h of slack before PHT-midnight of periodStart and 32h after the
  // last PHT millisecond of periodEnd, so the window still fully contains the
  // PHT period now that `incident_date` holds a true instant. Re-verified as
  // part of the incident_date timezone fix (2026-08-19).
  //
  // Do NOT "tidy" these into phtDayBoundsUtc without reading
  // fetch-window.ts and sliceBatchRowsToPairWindow in ledger-batch.ts first: these
  // bounds and its clip bounds are one definition, and moving them shifts sound-off
  // PAIRING (the one window-sensitive output — totals are clipped to inPeriod
  // by the engine, openDutyCount is not). Shrinking the pad, on the other
  // hand, WOULD break: at less than 8h of slack the naive shape starts
  // dropping period-edge incidents.
  const { fetchStartDate, fetchEndDate, startIso, endIso } = saFetchBounds(periodStart, periodEnd)

  // sa_critical_incidents' SELECT policy scopes rows to submitted_by/
  // assigned_to/admin/shared_audience — none of which relates to `sa_id`, an
  // `employees` id in a different id space from those auth.users ids.
  // Reading this one query through the caller's own RLS-scoped `supabase`
  // client would silently drop the reviewed SA's incident cells and minutes
  // out of the duty ledger for any non-admin caller (e.g. a supervisor
  // reviewing another SA's payroll) — zero rows, no error. Read it with the
  // service-role client instead, scoped to a deliberately narrow projection
  // — id, incident_date, time_spent_mins, detachment_id, plus the site/
  // client name — with NO incident narrative, ratings, or reporter
  // identity. That's the duty-ledger fact "this SA attended an incident at
  // this site at this time for N minutes," which supervisors already see on
  // this page today. This preserves today's behaviour rather than widening
  // anything; it's required only because the CI policy no longer grants
  // supervisors org-wide read. Every other query below keeps using the
  // passed-in `supabase` client unchanged. Degrades to `supabase` (i.e.
  // today's behaviour) when the service-role key isn't configured, rather
  // than crashing. Identical pattern to ledger-batch.ts's `incidentsClient`
  // (commit 855ed50c).
  const incidentsClient = hasAdminClient() ? createAdminClient() : supabase

  const spSelect = LEDGER_SELECTS.sp
  const detSelect = LEDGER_SELECTS.det
  const db = supabase as any
  const [spMcdo, spPs, detMcdo, detPs, other, incidents, soundoffRows, coverupRows, settings] = await Promise.all([
    readSource('sp_mcdo', () => db.from('sa_inspections_sp').select(spSelect)
      .eq('sa_id', saId).or(spWindowOr(startIso, endIso, fetchStartDate, fetchEndDate)).is('deleted_at', null), strict),
    readSource('sp_ps', () => db.from('sa_inspections_planet_sports_sp').select(spSelect)
      .eq('sa_id', saId).or(spWindowOr(startIso, endIso, fetchStartDate, fetchEndDate)).is('deleted_at', null), strict),
    readSource('det_mcdo', () => withDetWindow(db.from('sa_inspections_det').select(detSelect)
      .eq('sa_id', saId), fetchStartDate, fetchEndDate).is('deleted_at', null), strict),
    readSource('det_ps', () => withDetWindow(db.from('sa_inspections_planet_sports_det').select(detSelect)
      .eq('sa_id', saId), fetchStartDate, fetchEndDate).is('deleted_at', null), strict),
    readSource('other', () => db.from('sa_other_activities')
      .select(LEDGER_SELECTS.other)
      .eq('sa_id', saId).gte('activity_date', fetchStartDate).lte('activity_date', fetchEndDate), strict),
    readSource('incidents', () => (incidentsClient as any).from('sa_critical_incidents')
      .select(LEDGER_SELECTS.incidents)
      .eq('sa_id', saId).gte('incident_date', startIso).lt('incident_date', endIso).is('deleted_at', null), strict),
    readSource('soundoffs', () => db.from('sa_soundoffs')
      .select(LEDGER_SELECTS.soundoffs)
      .eq('sa_id', saId).gte('submitted_at', startIso).lt('submitted_at', endIso).is('deleted_at', null), strict),
    // Cover-up guard duty: the SA's own employee record on a guard post.
    // dtr_entries keys the person as guard_id (= employees.id, same id space
    // as sa_id). detachment_id is disambiguated per the multi-FK rule.
    readSource('coverups', () => db.from('dtr_entries')
      .select(LEDGER_SELECTS.coverups)
      .eq('guard_id', saId).gte('work_date', fetchStartDate).lte('work_date', fetchEndDate), strict),
    getSaPayrollLedgerSettings(supabase, { strict }),
  ])

  const sp = [
    ...spMcdo.map((r) => ({ ...r, _client: 'mcdo' as const })),
    ...spPs.map((r) => ({ ...r, _client: 'ps' as const })),
  ]
  const det = [
    ...detMcdo.map((r) => ({ ...r, _client: 'mcdo' as const })),
    ...detPs.map((r) => ({ ...r, _client: 'ps' as const })),
  ]
  const input: LedgerInput = {
    periodStart,
    periodEnd,
    soundoffs: normalizeSoundoffRows(soundoffRows),
    activities: normalizeActivityRows({ sp, det, other, incidents }),
    coverups: normalizeCoverupRows(coverupRows),
    settings,
  }
  return { input, rows: { sp, det, other, incidents, soundoffs: soundoffRows } }
}

export async function loadSaPayrollLedger(
  supabase: SupabaseClient,
  params: { saId: string; periodStart: string; periodEnd: string; nowMs?: number },
): Promise<SaPayrollLedgerData> {
  const { input, rows } = await loadLedgerInput(supabase, params, false)
  // Display ledger: a Start the SA is still on shift for is not an open duty
  // (on-duty-now.ts). Submit uses loadSaPayrollLedgerStrict, which is not split.
  const summary = splitOnDutyNow(buildDutyLedger(input), new Date(params.nowMs ?? Date.now()).toISOString())
  return { summary, settings: input.settings, rows }
}

export type StrictSaPayrollLedger = SaPayrollLedgerData & {
  input: LedgerInput
  fingerprint: string
  fingerprintVersion: number
}

/** Submit's reader: every source paged to completion, any error THROWS
 *  (LedgerUnavailableError), and the fingerprint of exactly what the engine saw.
 *  Call with the service-role client, AFTER the caller's ownership check. */
export async function loadSaPayrollLedgerStrict(
  supabase: SupabaseClient,
  params: { saId: string; periodStart: string; periodEnd: string },
): Promise<StrictSaPayrollLedger> {
  const { input, rows } = await loadLedgerInput(supabase, params, true)
  const summary = buildDutyLedger(input)
  return {
    summary,
    settings: input.settings,
    rows,
    input,
    fingerprint: fingerprintLedger({ periodStart: input.periodStart, periodEnd: input.periodEnd, summary }),
    fingerprintVersion: LEDGER_FINGERPRINT_VERSION,
  }
}
