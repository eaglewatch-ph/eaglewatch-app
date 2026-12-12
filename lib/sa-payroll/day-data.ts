// lib/sa-payroll/day-data.ts
//
// The rows the SA payroll DAY PAGE shows and the day fingerprint hashes: inspections (McDo + Planet Sports, single-post and detachment),
// other activities, critical incidents (narrow projection, no narrative) and sound-offs - grouped by PHT day inside one pay period.
// One unified DayVisit list per day (source discriminates). Day attribution matches the ledger: the PHT date of the visit's START.
// A DET inspection is credited only when DATED (visit_date set): the typed span time_in -> time_out, fetched by visit_date; an undated one is never shown.
// A DATED SP inspection (visit_date set, #1638) is the typed PHT span (visitSpan, an invalid span is skipped like the ledger) and is
// fetched by visit_date as well as submitted_at (spWindowOr). A legacy one starts `time_spent_mins` before it was submitted (60 when
// missing), exactly as normalizeActivityRows does.
//
// STRICT: every source is paged to completion and any error returns { ok: false }; callers show "Couldn't load ..." and refuse to tick /
// approve. Call with the service-role client AFTER the caller's gate. Same fetch window as the ledger (saFetchBounds, +-1 day), then
// clipped to the period (clipDayRowsToPeriod) and grouped by day. fetchDayRows / clipDayRowsToPeriod are split out so the post-approval day-drift
// scanner (approved-day-drift.ts) reads ONCE per SA over the union of that SA's windows and clips per DMC through the very same code.

import type { SupabaseClient } from '@supabase/supabase-js'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { phtDateOf } from './duty-ledger'
import type { DayVisit } from './day-fingerprint'
import { saFetchBounds, spWindowOr, withDetWindow, type SaFetchBounds } from './fetch-window'
import { DET_VISIT_COLUMNS, SP_VISIT_COLUMNS } from './ledger-selects'
import { visitSpan } from '@/lib/sa-inspections/visit-span'
import { detVisitSpan } from '@/lib/sa-inspections/det-visit'

/* eslint-disable @typescript-eslint/no-explicit-any */

export type DayRows = {
  sp: any[]; spPs: any[]; det: any[]; detPs: any[]; other: any[]; incidents: any[]; soundoffs: any[]
}

const SP_SELECT =
  `id, submitted_at, ${SP_VISIT_COLUMNS}, guard_name, travel_time_mins, time_spent_mins, travel_path_signed, health_declaration_done, ` +
  'opening_closing_checklist_done, lfo_compliant, tickler_policy_compliant, break_receipts_compliant, bag_inspection_compliant, ' +
  'uniform_hygiene_deviations, uniform_appearance_rating, logbook_rating, cellphone_compliance_rating, attendance_rating, ' +
  'rm_mic_concerns, sa_recommendation, store_id, detachments(name)'
const DET_SELECT =
  `id, ${DET_VISIT_COLUMNS}, travel_time_mins, time_spent_mins, cellphone_policy_ok, uniform_haircut_ok, logbook_recording_ok, ` +
  'guard_appraisal_done, remarks, security_hazards_notes, detachment_id, detachments(name)'
const OTHER_SELECT = 'id, activity_date, end_date, time_in, time_out, category, findings, detachment_id, detachments(name)'
const INCIDENT_SELECT = 'id, incident_date, time_spent_mins, risk_category, detachment_id, detachments(name)'
const SOUNDOFF_SELECT = 'id, submitted_at, status, type, shift'

const MIN_MS = 60_000
const iso = (ms: number) => new Date(ms).toISOString()
const num = (v: unknown): number | null => (v === null || v === undefined || Number.isNaN(Number(v)) ? null : Number(v))
const bool = (v: unknown): boolean | null => (typeof v === 'boolean' ? v : null)
const phtWallToIso = (date: string, time: string) => new Date(`${date}T${time}+08:00`).toISOString()

type SpFrame = { arrivedAt: string | null; departedAt: string; spent: number | null; startIso: string; typed: boolean }
/** The SP visit's own time frame, exactly as the ledger credits it (normalizeActivityRows): a DATED row (visit_date set,
 *  #1638) is the typed PHT span; a legacy row is [submitted - time spent (60 when missing), submitted]. Null = a dated
 *  row whose span will not parse: the ledger skips it (fail closed), so the day page does too. */
function spFrame(r: any): SpFrame | null {
  if (r.visit_date != null) {
    const span = visitSpan(r)
    if (!span) {
      console.error('[sa-payroll] dated SP inspection has an invalid visit span - skipped', { id: r.id })
      return null
    }
    return { arrivedAt: span.startIso, departedAt: span.endIso, spent: span.mins, startIso: span.startIso, typed: true }
  }
  const departed = r.submitted_at as string
  const spent = num(r.time_spent_mins)
  // Same start the ledger uses: submitted - time spent, 60 min when missing.
  const startIso = iso(Date.parse(departed) - Math.max(0, spent ?? 60) * MIN_MS)
  return { arrivedAt: spent === null ? null : startIso, departedAt: departed, spent, startIso, typed: false }
}

function spVisit(r: any, source: 'sp_mcdo' | 'sp_ps'): DayVisit | null {
  const frame = spFrame(r)
  if (!frame) return null
  const { arrivedAt, departedAt, spent, startIso, typed } = frame
  const findings = [r.rm_mic_concerns, r.sa_recommendation].filter((x) => typeof x === 'string' && x.trim() !== '').join('\n')
  return {
    source, id: r.id, ...(typed ? { typedSpan: true as const } : {}), workDate: phtDateOf(startIso),
    storeId: r.store_id ?? null, storeName: r.detachments?.name ?? null, guardName: r.guard_name ?? null,
    arrivedAt, departedAt,
    travelMins: num(r.travel_time_mins), spentMins: spent,
    checks: {
      travelPathSigned: bool(r.travel_path_signed), healthDeclaration: bool(r.health_declaration_done),
      openingClosing: bool(r.opening_closing_checklist_done), lfoCompliant: bool(r.lfo_compliant),
      ticklerCompliant: bool(r.tickler_policy_compliant), breakReceipts: bool(r.break_receipts_compliant),
      bagInspection: bool(r.bag_inspection_compliant),
      noUniformDeviations: Array.isArray(r.uniform_hygiene_deviations) ? r.uniform_hygiene_deviations.length === 0 : null,
    },
    ratings: {
      uniformAppearance: num(r.uniform_appearance_rating), logbook: num(r.logbook_rating),
      cellphone: num(r.cellphone_compliance_rating), attendance: num(r.attendance_rating),
    },
    findings: findings === '' ? null : findings, label: null,
  }
}

/** A Detachment visit is the typed span exactly as the ledger credits it (normalizeActivityRows); null = undated (never credited) or a span that will not parse. */
function detVisit(r: any, source: 'det_mcdo' | 'det_ps'): DayVisit | null {
  if (r.visit_date == null) return null
  const span = detVisitSpan(r)
  if (!span) {
    console.error('[sa-payroll] dated det inspection has an invalid visit span - skipped', { id: r.id })
    return null
  }
  return {
    source, id: r.id, typedSpan: true as const, workDate: phtDateOf(span.startIso),
    storeId: r.detachment_id ?? null, storeName: r.detachments?.name ?? null, guardName: null,
    arrivedAt: span.startIso, departedAt: span.endIso,
    travelMins: num(r.travel_time_mins), spentMins: span.mins,
    checks: {
      cellphonePolicy: bool(r.cellphone_policy_ok), uniformHaircut: bool(r.uniform_haircut_ok),
      logbookRecording: bool(r.logbook_recording_ok), guardAppraisal: bool(r.guard_appraisal_done),
    },
    ratings: {},
    findings: [r.remarks, r.security_hazards_notes].filter((x) => typeof x === 'string' && x.trim() !== '').join('\n') || null,
    label: null,
  }
}

function otherVisit(r: any): DayVisit {
  const arrived = phtWallToIso(r.activity_date, String(r.time_in))
  const departed = phtWallToIso(r.end_date ?? r.activity_date, String(r.time_out))
  const mins = Math.round((Date.parse(departed) - Date.parse(arrived)) / MIN_MS)
  return {
    source: 'other_activity', id: r.id, workDate: phtDateOf(arrived),
    storeId: r.detachment_id ?? null, storeName: r.detachments?.name ?? null, guardName: null, arrivedAt: arrived, departedAt: departed,
    travelMins: null, spentMins: mins > 0 ? mins : null, checks: {}, ratings: {},
    findings: typeof r.findings === 'string' && r.findings.trim() !== '' ? r.findings : null, label: r.category ?? null,
  }
}

function incidentVisit(r: any): DayVisit {
  return {
    source: 'incident', id: r.id, workDate: phtDateOf(r.incident_date),
    storeId: r.detachment_id ?? null, storeName: r.detachments?.name ?? null, guardName: null, arrivedAt: r.incident_date, departedAt: null,
    travelMins: null, spentMins: num(r.time_spent_mins), checks: {}, ratings: {}, findings: null, label: r.risk_category ?? null,
  }
}

function soundoffVisit(r: any): DayVisit {
  return {
    source: 'soundoff', id: r.id, workDate: phtDateOf(r.submitted_at), storeId: null, storeName: null, guardName: null,
    arrivedAt: r.submitted_at, departedAt: null, travelMins: null, spentMins: null, checks: {}, ratings: {}, findings: null,
    label: [r.type, r.status, r.shift].filter(Boolean).join(' · '),
  }
}

/** Pure: raw rows -> visits grouped by PHT day, days outside [periodStart, periodEnd] dropped, each day ordered by arrival then id. */
export function buildDayVisits(rows: DayRows, periodStart: string, periodEnd: string): Map<string, DayVisit[]> {
  const all: DayVisit[] = [
    ...rows.sp.map((r) => spVisit(r, 'sp_mcdo')), ...rows.spPs.map((r) => spVisit(r, 'sp_ps')),
    ...rows.det.map((r) => detVisit(r, 'det_mcdo')), ...rows.detPs.map((r) => detVisit(r, 'det_ps')),
    ...rows.other.map(otherVisit), ...rows.incidents.map(incidentVisit), ...rows.soundoffs.map(soundoffVisit),
  ].filter((v): v is DayVisit => v !== null)
  const byDay = new Map<string, DayVisit[]>()
  for (const v of all) {
    if (v.workDate < periodStart || v.workDate > periodEnd) continue
    const list = byDay.get(v.workDate)
    if (list) list.push(v)
    else byDay.set(v.workDate, [v])
  }
  const key = (v: DayVisit) => v.arrivedAt ?? v.departedAt ?? ''
  for (const list of byDay.values()) {
    list.sort((a, b) => (Date.parse(key(a)) || 0) - (Date.parse(key(b)) || 0) || a.id.localeCompare(b.id))
  }
  return byDay
}

/** The fetch window of one read: the period's own `saFetchBounds`, or the UNION of several periods' (min start, max end). */
export type DayFetchBounds = Pick<SaFetchBounds, 'fetchStartDate' | 'fetchEndDate' | 'startIso' | 'endIso'>

/** The seven STRICT paged reads for one SA over `bounds` (predicates unchanged). Every source is paged to completion; any error is { ok: false }. */
export async function fetchDayRows(
  admin: SupabaseClient,
  saId: string,
  bounds: DayFetchBounds,
): Promise<{ ok: true; rows: DayRows } | { ok: false }> {
  const { fetchStartDate, fetchEndDate, startIso, endIso } = bounds
  const db = admin as any
  try {
    const [sp, spPs, det, detPs, other, incidents, soundoffs] = await Promise.all([
      fetchAllRows<any>(() => db.from('sa_inspections_sp').select(SP_SELECT).eq('sa_id', saId).or(spWindowOr(startIso, endIso, fetchStartDate, fetchEndDate)).is('deleted_at', null)),
      fetchAllRows<any>(() => db.from('sa_inspections_planet_sports_sp').select(SP_SELECT).eq('sa_id', saId).or(spWindowOr(startIso, endIso, fetchStartDate, fetchEndDate)).is('deleted_at', null)),
      fetchAllRows<any>(() => withDetWindow(db.from('sa_inspections_det').select(DET_SELECT).eq('sa_id', saId), fetchStartDate, fetchEndDate).is('deleted_at', null)),
      fetchAllRows<any>(() => withDetWindow(db.from('sa_inspections_planet_sports_det').select(DET_SELECT).eq('sa_id', saId), fetchStartDate, fetchEndDate).is('deleted_at', null)),
      fetchAllRows<any>(() => db.from('sa_other_activities').select(OTHER_SELECT).eq('sa_id', saId).gte('activity_date', fetchStartDate).lte('activity_date', fetchEndDate)),
      fetchAllRows<any>(() => db.from('sa_critical_incidents').select(INCIDENT_SELECT).eq('sa_id', saId).gte('incident_date', startIso).lt('incident_date', endIso).is('deleted_at', null)),
      fetchAllRows<any>(() => db.from('sa_soundoffs').select(SOUNDOFF_SELECT).eq('sa_id', saId).gte('submitted_at', startIso).lt('submitted_at', endIso).is('deleted_at', null)),
    ])
    return { ok: true, rows: { sp, spPs, det, detPs, other, incidents, soundoffs } }
  } catch (e) {
    console.error('[sa-payroll] day visits unavailable', e)
    return { ok: false }
  }
}

/** Pure: re-applies EXACTLY the predicates of ONE period's own fetch (`fetchDayRows` over `saFetchBounds(periodStart, periodEnd)`) to rows fetched over a
 *  wider window (the union of an SA's DMC windows), so a scanner that reads once per SA hands `buildDayVisits` byte-identical input to what the approve gate
 *  hashed. Without it a row inside the wider window but outside this period's (a legacy SP row submitted just after this period's end whose time spent
 *  reaches back into it) would change a day's fingerprint. Pattern: sliceBatchRowsToPairWindow (ledger-batch.ts), but these are the DAY reads' predicates -
 *  the SP rows follow `spWindowOr` (submitted_at in window OR visit_date in the date window), not the ledger slicer's per-kind rule. */
export function clipDayRowsToPeriod(rows: DayRows, periodStart: string, periodEnd: string): DayRows {
  const b = saFetchBounds(periodStart, periodEnd)
  // Epoch comparison, not string comparison: PostgREST returns `+00:00`-suffixed timestamps and the bounds are `Z`-suffixed, which sort differently at an exact boundary.
  const ts = (v: string | null | undefined) => {
    if (!v) return false
    const t = Date.parse(v)
    return t >= b.startMs && t < b.endMs
  }
  const day = (v: string | null | undefined) => !!v && v >= b.fetchStartDate && v <= b.fetchEndDate
  const sp = (r: any) => ts(r.submitted_at) || day(r.visit_date)
  return {
    sp: rows.sp.filter(sp), spPs: rows.spPs.filter(sp),
    det: rows.det.filter((r) => day(r.visit_date)), detPs: rows.detPs.filter((r) => day(r.visit_date)),
    other: rows.other.filter((r) => day(r.activity_date)),
    incidents: rows.incidents.filter((r) => ts(r.incident_date)),
    soundoffs: rows.soundoffs.filter((r) => ts(r.submitted_at)),
  }
}

export async function loadDayVisits(
  admin: SupabaseClient,
  args: { saId: string; periodStart: string; periodEnd: string },
): Promise<{ ok: true; byDay: Map<string, DayVisit[]> } | { ok: false }> {
  const { saId, periodStart, periodEnd } = args
  const fetched = await fetchDayRows(admin, saId, saFetchBounds(periodStart, periodEnd))
  if (!fetched.ok) return { ok: false }
  // The same clip the day-drift scanner applies to its union read: one code path for the gate and the scanner. Over the period's own rows it keeps everything.
  return { ok: true, byDay: buildDayVisits(clipDayRowsToPeriod(fetched.rows, periodStart, periodEnd), periodStart, periodEnd) }
}
