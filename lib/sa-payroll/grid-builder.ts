import type { SupabaseClient } from '@supabase/supabase-js'
import { visitSpan } from '@/lib/sa-inspections/visit-span'
import { detVisitSpan } from '@/lib/sa-inspections/det-visit'
import { otherActivityCells } from './other-activity-hours'
import { addDaysPHT } from '@/lib/datetime/pht'
import { loadSaPayrollLedger, clientToBucket } from './ledger-loader'
import type { LedgerSummary } from './duty-ledger'
import { formatPhtDateTime } from '@/lib/datetime/pht-datetime'

export type Bucket = 'mcdo' | 'operation' | 'admin'
export type CellSource =
  | 'override'
  | 'inspection_sp'
  | 'inspection_det'
  | 'other_activity'
  | 'incident'
  | 'soundoff'
  | 'coverup'
  | 'dayoff'

export type CellSlot = {
  label: string
  source: CellSource
  bucket: Bucket
  sourceUrl?: string
  tooltip?: string
  /** dtr_entries id for cover-up cells — keys the pay-status review chip. */
  coverupDtrEntryId?: string
  /** The cover-up's post + store when the grid was built (coverupScopeKey): the review is saved against it. */
  coverupScopeKey?: string
}

// A cell can carry a primary event plus one stacked "extra" event when a
// shorter event (typically a sound-off start/end at exactly XX:HH) lands in
// the same hour as a longer-running event. Without this, the lower-priority
// event was silently dropped — see JO Marlon, 28 Apr 18:00 (inspection until
// 18:07 + sound-off end at 18:30 sharing the same hour cell).
export type Cell = (CellSlot & {
  extra?: CellSlot | null
}) | null

export type PayrollGrid = {
  startDate: string
  endDate: string
  dates: string[]
  hours: string[] // e.g., '08:00'
  cells: Record<string, Record<string, Cell>>
  /** Duty-window tint per (date, hour) — display only; totals live in `ledger`. */
  shading: Record<string, Record<string, 'duty' | null>>
  /** Per-day ledger numbers, ALL in minutes (durations, not hour-cell counts). */
  dailyLedger: Record<string, { workedMins: number; mcdo: number; operation: number; admin: number }>
  /** The engine output — every total on every surface reads from here. */
  ledger: LedgerSummary
}

// Hours fall back to 08:00–19:00 (12 rows) when there's nothing to display,
// but the grid widens to cover the SA's earliest start / latest end so a
// 6 AM Start of Duty or a 21:00 incident is actually visible.
const DEFAULT_MIN_HOUR = 8
const DEFAULT_MAX_HOUR = 19

function fmtHour(h: number): string {
  return `${String(h).padStart(2, '0')}:00`
}

function expandHours(min: number, max: number): string[] {
  const out: string[] = []
  for (let h = min; h <= max; h++) out.push(fmtHour(h))
  return out
}

function datesBetween(startDate: string, endDate: string): string[] {
  const out: string[] = []
  let cur = startDate
  while (cur <= endDate) {
    out.push(cur)
    cur = addDaysPHT(cur, 1)
  }
  return out
}

// Time arithmetic in Asia/Manila. timestamptz columns come back as UTC
// strings; using getHours()/getDate() on those returns server-local time
// (UTC on Vercel) which silently misclassifies events. The Philippines does
// not observe DST so a fixed +08 offset is safe.
const PHT_OFFSET_MS = 8 * 60 * 60 * 1000
function phtParts(ts: Date): { year: number; month: number; day: number; hour: number; minute: number } {
  const u = new Date(ts.getTime() + PHT_OFFSET_MS)
  return {
    year: u.getUTCFullYear(),
    month: u.getUTCMonth() + 1,
    day: u.getUTCDate(),
    hour: u.getUTCHours(),
    minute: u.getUTCMinutes(),
  }
}
function phtHour(ts: Date): number { return phtParts(ts).hour }
function phtMinute(ts: Date): number { return phtParts(ts).minute }
function hourKey(ts: Date): string {
  return `${String(phtHour(ts)).padStart(2, '0')}:00`
}
function dateKey(ts: Date): string {
  const p = phtParts(ts)
  return `${p.year}-${String(p.month).padStart(2, '0')}-${String(p.day).padStart(2, '0')}`
}

function floorToHourMs(ms: number): number {
  // floor to the PHT hour boundary (PHT offset is whole hours, so UTC-hour
  // flooring lands on the same wall-clock boundary)
  return ms - (ms % 3_600_000)
}
function hhmmPHT(iso: string): string {
  const p = phtParts(new Date(iso))
  return `${String(p.hour).padStart(2, '0')}:${String(p.minute).padStart(2, '0')}`
}

// Priority: higher number wins.
const PRIORITY: Record<CellSource, number> = {
  override: 100,
  inspection_sp: 80,
  inspection_det: 80,
  other_activity: 60,
  incident: 40,
  soundoff: 20,
  coverup: 15,
  dayoff: 10,
}

function placeCell(
  cells: PayrollGrid['cells'],
  date: string,
  hour: string,
  candidate: NonNullable<Cell>,
): void {
  if (!cells[date]) return
  if (!(hour in cells[date])) return
  const existing = cells[date][hour]
  if (!existing) {
    cells[date][hour] = candidate
    return
  }
  // Same source key — collapse (e.g. a span re-placed on the same hour).
  // Source URLs are per-record, so two different records with the same label
  // no longer collapse: the second is kept as the stacked extra. The one
  // exception is a day-off: several rows for one day must not stack an extra
  // on every hour, so the FIRST record keeps the whole day.
  const sameKey =
    existing.source === candidate.source &&
    existing.label === candidate.label &&
    (candidate.source === 'dayoff' || (existing.sourceUrl ?? '') === (candidate.sourceUrl ?? ''))
  if (sameKey) return

  if (PRIORITY[candidate.source] > PRIORITY[existing.source]) {
    // Higher priority wins primary; demote the existing event to extra.
    const { extra: _drop, ...prevPrimary } = existing
    cells[date][hour] = { ...candidate, extra: prevPrimary }
  } else {
    // Lower-priority candidate becomes extra (only one extra slot — last
    // one wins on tie since most collisions are start/end sound-offs).
    cells[date][hour] = { ...existing, extra: { ...candidate } }
  }
}

// Per-record detail routes — every event cell links to ITS OWN record. A bare
// list URL (`/soundoff`) is the viewer's own list, which is wrong for an admin
// reviewing someone else's payroll.
const SA_REPORTS = '/dashboard/reports/securityassistant'
function soundoffUrl(id: string): string {
  return `${SA_REPORTS}/soundoff/${id}`
}

const OTHER_CATEGORY_LABEL: Record<string, string> = {
  critical_incident_handling: 'INCIDENT',
  cctv_review:                'CCTV',
  store_opening:              'OPENING',
  guard_recruitment:          'RECRUIT',
  errand:                     'ERRAND',
  police_coordination:        'POLICE',
  client_meeting:             'MEETING',
  other:                      'OTHER',
}

/** (date, hour) cells a dated SP visit covers: the same shape as an Other Activity span. */
function visitCells(row: any) {
  return otherActivityCells({
    activity_date: row.visit_date, end_date: row.end_date, time_in: String(row.start_time), time_out: String(row.end_time),
  })
}

/** (date, hour) cells a dated DET visit covers (display only; hours are credited in full to the start date by the engine). */
function detCells(row: any) {
  return otherActivityCells({
    activity_date: row.visit_date, end_date: row.end_date, time_in: String(row.time_in), time_out: String(row.time_out),
  })
}

export async function buildSAPayrollGrid(
  supabase: SupabaseClient,
  params: { saId: string; startDate: string; endDate: string; dmcId: string | null; nowMs?: number },
): Promise<PayrollGrid> {
  const { saId, startDate, endDate, dmcId, nowMs } = params
  const dates = datesBetween(startDate, endDate)

  const [data, overridesRes] = await Promise.all([
    loadSaPayrollLedger(supabase, { saId, periodStart: startDate, periodEnd: endDate, nowMs }),
    dmcId
      ? (supabase as any)
          .from('sa_payroll_cell_overrides')
          .select('id, cell_date, cell_hour_start, override_value, edited_by, edited_at, reason')
          .eq('payroll_dmc_id', dmcId)
      : Promise.resolve({ data: [] as any[] }),
  ])
  const { summary, rows } = data
  // Newest edit first, so it is placed first and keeps the cell; an older row
  // on the same hour drops to the extra slot. Same rule as the 20261002090100
  // cleanup (edited_at DESC, id DESC). The UNIQUE cell key stops new stacks,
  // but this read never trusts PostgREST's unspecified row order.
  const overrides = {
    ...overridesRes,
    data: [...((overridesRes.data ?? []) as any[])].sort((a, b) =>
      (Date.parse(b.edited_at) || 0) - (Date.parse(a.edited_at) || 0)
      || (String(b.id) > String(a.id) ? 1 : String(b.id) < String(a.id) ? -1 : 0),
    ),
  }
  const sp = { data: rows.sp }
  const det = { data: rows.det }
  const other = { data: rows.other }
  const incidents = { data: rows.incidents }
  const soundoffs = { data: rows.soundoffs }

  // Determine the hour-row range from the actual data so a 6 AM Start of Duty
  // or a 22:00 inspection isn't silently dropped. Default to 08:00–19:00 when
  // there's no data yet (fresh period).
  let minHour = DEFAULT_MIN_HOUR
  let maxHour = DEFAULT_MAX_HOUR
  let sawData = false
  function noteHour(h: number) {
    if (h < 0 || h > 23) return
    if (!sawData) { minHour = h; maxHour = h; sawData = true; return }
    if (h < minHour) minHour = h
    if (h > maxHour) maxHour = h
  }
  // Loader rows cover period ± 1 day (for sound-off pairing); only rows on a
  // VISIBLE date may widen the hour window, or a padding-day event adds empty
  // rows across the whole grid.
  const inGridDates = (d: string) => d >= startDate && d <= endDate
  for (const row of (sp.data ?? []) as any[]) {
    if (row.visit_date != null) {
      // Dated visit: note EVERY generated cell on a visible date, so 23:30 -> 01:30 widens the window to 23, 0 and 1.
      if (!visitSpan(row)) continue
      for (const { date, hour } of visitCells(row)) if (inGridDates(date)) noteHour(hour)
      continue
    }
    const ts = new Date(row.submitted_at)
    if (!inGridDates(dateKey(ts))) continue
    const mins = Math.max(60, Number(row.time_spent_mins ?? 60))
    const span = Math.min(3, Math.max(1, Math.ceil(mins / 60)))
    noteHour(phtHour(ts))
    noteHour(phtHour(ts) - span)
  }
  for (const row of (det.data ?? []) as any[]) {
    if (row.visit_date == null || !detVisitSpan(row)) continue
    for (const { date, hour } of detCells(row)) if (inGridDates(date)) noteHour(hour)
  }
  for (const row of (other.data ?? []) as any[]) {
    if (!inGridDates(row.activity_date as string)) continue
    const startH = parseInt(String(row.time_in).slice(0, 2), 10)
    const endH = parseInt(String(row.time_out).slice(0, 2), 10)
    const overnight = row.end_date && row.end_date > row.activity_date
    noteHour(startH)
    if (overnight) {
      // Plot reaches midnight on day 1 and 00:00..endH on day 2 — note
      // both terminal hours so the visible window expands accordingly.
      noteHour(23)
      noteHour(endH)
    } else {
      noteHour(endH)
    }
  }
  for (const row of (incidents.data ?? []) as any[]) {
    const ts = new Date(row.incident_date)
    if (!inGridDates(dateKey(ts))) continue
    noteHour(phtHour(ts))
  }
  for (const row of (soundoffs.data ?? []) as any[]) {
    if (row.status === 'day_off') continue // day-offs never widen the hour window
    const ts = new Date(row.submitted_at)
    if (!inGridDates(dateKey(ts))) continue
    noteHour(phtHour(ts))
  }
  for (const row of (overrides.data ?? []) as any[]) {
    const h = parseInt(String(row.cell_hour_start).slice(0, 2), 10)
    if (Number.isFinite(h)) noteHour(h)
  }
  for (const duty of summary.duties) {
    noteHour(phtHour(new Date(duty.startAt)))
    noteHour(phtHour(new Date(duty.endAt)))
  }
  for (const c of summary.coverUps) {
    if (c.timeIn) noteHour(phtHour(new Date(c.timeIn)))
    if (c.timeOut) noteHour(phtHour(new Date(c.timeOut)))
  }
  // Always include the default window so the grid never collapses to a single
  // hour when the SA only has one event (e.g., a 6 AM start with nothing else).
  if (sawData) {
    minHour = Math.min(minHour, DEFAULT_MIN_HOUR)
    maxHour = Math.max(maxHour, DEFAULT_MAX_HOUR)
  }
  const HOURS = expandHours(minHour, maxHour)

  const cells: PayrollGrid['cells'] = {}
  for (const d of dates) {
    cells[d] = {}
    for (const h of HOURS) cells[d][h] = null
  }

  // Resolve override editor names so the cell tooltip can show
  // "edited by {name} {date}". Pulled here once, used in the override
  // placement loop below.
  const overrideEditorIds = Array.from(new Set(
    ((overrides.data ?? []) as any[]).map((r) => r.edited_by).filter((v): v is string => !!v),
  ))
  const overrideEditorNameById = new Map<string, string>()
  if (overrideEditorIds.length > 0) {
    const { data: editorRows } = await (supabase as any)
      .from('employees')
      .select('user_id, full_name')
      .in('user_id', overrideEditorIds)
    for (const r of (editorRows ?? []) as Array<{ user_id: string; full_name: string | null }>) {
      if (r.user_id) overrideEditorNameById.set(r.user_id, r.full_name ?? '')
    }
  }

  // -- SP inspections --------------------------------------------
  for (const row of (sp.data ?? []) as any[]) {
    if (row.visit_date != null) {
      // Dated visit: the real typed span on visit_date / end_date. An invalid span is skipped (the ledger skips it too).
      const span = visitSpan(row)
      if (!span) continue
      const storeName: string = row.detachments?.name ?? 'INSPECT'
      const bucket = clientToBucket(row.detachments?.clients?.name, true)
      const url = row._client === 'ps'
        ? `/dashboard/reports/securityassistant/planet-sports/inspection/${row.id}`
        : `/dashboard/reports/securityassistant/mcdonalds/inspection/${row.id}`
      const tooltip = `${storeName} — Inspection (SP)\nStart: ${row.visit_date} ${String(row.start_time).slice(0, 5)}  ·  End: ${row.end_date} ${String(row.end_time).slice(0, 5)}  ·  ${span.mins} min`
      for (const { date, hour } of visitCells(row)) {
        if (!(date in cells)) continue
        placeCell(cells, date, `${String(hour).padStart(2, '0')}:00`, {
          label: storeName, source: 'inspection_sp', bucket, sourceUrl: url, tooltip,
        })
      }
      continue
    }
    const ts = new Date(row.submitted_at)
    const date = dateKey(ts)
    if (!(date in cells)) continue
    const clientName: string | undefined = row.detachments?.clients?.name
    const storeName: string = row.detachments?.name ?? 'INSPECT'
    const mins = Math.max(60, Number(row.time_spent_mins ?? 60))
    const spanHours = Math.min(3, Math.max(1, Math.ceil(mins / 60)))
    const bucket = clientToBucket(clientName, true)
    // Show the full detachment name, not the uppercased / 10-char truncated
    // form — the cell wraps to fit. Keeps inspection rows readable instead
    // of "MCDO MATAL" / "MCDO BANAU".
    const label = storeName
    const endHour = phtHour(ts)
    const url = row._client === 'ps'
      ? `/dashboard/reports/securityassistant/planet-sports/inspection/${row.id}`
      : `/dashboard/reports/securityassistant/mcdonalds/inspection/${row.id}`
    const startLabel = `${String(Math.max(minHour, endHour - spanHours)).padStart(2, '0')}:00`
    const endLabel   = `${String(endHour).padStart(2, '0')}:${String(phtMinute(ts)).padStart(2, '0')}`
    const tooltip = `${storeName} — Inspection (SP)\nStart: ${startLabel}  ·  End: ${endLabel}  ·  ${mins} min`
    for (let i = 0; i < spanHours; i++) {
      const h = endHour - i
      placeCell(cells, date, `${String(h).padStart(2, '0')}:00`, {
        label, source: 'inspection_sp', bucket, sourceUrl: url, tooltip,
      })
    }
  }

  // -- DET inspections -------------------------------------------
  for (const row of (det.data ?? []) as any[]) {
    // Dated visit only (an undated row earns nothing and shows nothing); an invalid span is skipped like the ledger does.
    if (row.visit_date == null) continue
    const span = detVisitSpan(row)
    if (!span) continue
    const clientName: string | undefined = row.detachments?.clients?.name
    const detName: string = row.detachments?.name ?? 'DET'
    const bucket = clientToBucket(clientName, true)
    const url = row._client === 'ps'
      ? `/dashboard/reports/securityassistant/planet-sports/inspection/det/${row.id}`
      : `/dashboard/reports/securityassistant/inspection/det/${row.id}`
    const tooltip = `${detName} — Inspection (Detachment)\nStart: ${row.visit_date} ${String(row.time_in).slice(0, 5)}  ·  End: ${row.end_date} ${String(row.time_out).slice(0, 5)}  ·  ${span.mins} min`
    for (const { date, hour } of detCells(row)) {
      if (!(date in cells)) continue
      placeCell(cells, date, `${String(hour).padStart(2, '0')}:00`, {
        label: detName, source: 'inspection_det', bucket, sourceUrl: url, tooltip,
      })
    }
  }

  // -- Other activities ------------------------------------------
  for (const row of (other.data ?? []) as any[]) {
    const startDate = row.activity_date as string
    const endDate = (row.end_date as string | null) ?? startDate
    const timeIn: string = row.time_in
    const timeOut: string = row.time_out
    const clientName: string | undefined = row.detachments?.clients?.name
    const bucket = clientToBucket(clientName, !!row.detachment_id)
    const catLabel = OTHER_CATEGORY_LABEL[row.category] ?? 'OTHER'
    const label = row.detachments?.name ?? catLabel
    const url = `${SA_REPORTS}/inspection/other/${row.id}`
    const where = row.detachments?.name ? ` — ${row.detachments.name}` : ''
    const tooltip = `${catLabel}${where}\nStart: ${startDate} ${timeIn.slice(0, 5)}  ·  End: ${endDate} ${timeOut.slice(0, 5)}`

    for (const { date, hour } of otherActivityCells(row)) {
      if (!(date in cells)) continue
      placeCell(cells, date, `${String(hour).padStart(2, '0')}:00`, {
        label, source: 'other_activity', bucket, sourceUrl: url, tooltip,
      })
    }
  }

  // -- Critical incidents ----------------------------------------
  for (const row of (incidents.data ?? []) as any[]) {
    const ts = new Date(row.incident_date)
    const date = dateKey(ts)
    if (!(date in cells)) continue
    const clientName: string | undefined = row.detachments?.clients?.name
    const bucket = clientToBucket(clientName, !!row.detachment_id)
    const storeName = row.detachments?.name ?? 'UNKNOWN'
    const label = row.detachments?.name ? `${row.detachments.name}!` : 'INCIDENT'
    const hh = String(phtHour(ts)).padStart(2, '0')
    const mm = String(phtMinute(ts)).padStart(2, '0')
    placeCell(cells, date, hourKey(ts), {
      label, source: 'incident', bucket,
      sourceUrl: `/dashboard/reports/securityassistant/critical-incident/${row.id}`,
      tooltip: `${storeName} — Critical incident\nAt: ${hh}:${mm}`,
    })
  }

  // -- Sound-offs -----------------------------------------------
  for (const row of (soundoffs.data ?? []) as any[]) {
    const ts = new Date(row.submitted_at)
    const date = dateKey(ts)
    if (!(date in cells)) continue
    if (row.status === 'day_off') {
      for (const h of HOURS) {
        placeCell(cells, date, h, {
          label: 'OFF', source: 'dayoff', bucket: 'admin',
          sourceUrl: soundoffUrl(row.id),
          tooltip: 'Day off',
        })
      }
      continue
    }
    const label = row.type === 'start' ? 'Sound-off-Start' : row.type === 'end' ? 'Sound-off-End' : 'DUTY'
    const hh = String(phtHour(ts)).padStart(2, '0')
    const mm = String(phtMinute(ts)).padStart(2, '0')
    placeCell(cells, date, hourKey(ts), {
      label, source: 'soundoff', bucket: 'admin',
      sourceUrl: soundoffUrl(row.id),
      tooltip: `Sound-off ${row.type}${row.shift ? ` (${row.shift})` : ''}\nAt: ${hh}:${mm}`,
    })
  }

  // -- Cover-up guard duty (distinct block, deep-linked to the DTR) ------
  for (const c of summary.coverUps) {
    if (!c.timeIn || !c.timeOut) continue // no window → stat only, nothing to paint
    const label = `COVER-UP — ${c.detachmentName}`
    const timeRange = `${hhmmPHT(c.timeIn)}–${hhmmPHT(c.timeOut)}`
    const tooltip = `Rendered cover-up at ${c.detachmentName}${c.shift ? ` — ${c.shift}` : ''} ${timeRange}\nGuard-post duty under your employee record. Excluded from SA totals; counted under Cover-ups.`
    let t = floorToHourMs(Date.parse(c.timeIn))
    const end = Date.parse(c.timeOut)
    while (t < end) {
      const d = new Date(t)
      placeCell(cells, dateKey(d), hourKey(d), {
        label, source: 'coverup', bucket: 'admin',
        sourceUrl: c.deepLink ?? undefined, tooltip,
        coverupDtrEntryId: c.dtrEntryId,
        coverupScopeKey: c.scopeKey,
      })
      t += 3_600_000
    }
  }

  // -- Overrides (highest priority) ------------------------------
  for (const row of (overrides.data ?? []) as any[]) {
    const date = row.cell_date as string
    if (!(date in cells)) continue
    const hour = (row.cell_hour_start as string).slice(0, 5)
    const editorName = row.edited_by ? overrideEditorNameById.get(row.edited_by) ?? null : null
    const editedAt = row.edited_at as string | null
    const attribution = editorName
      ? `edited by ${editorName}${editedAt ? ` ${formatPhtDateTime(new Date(editedAt), 'medium')}` : ''}`
      : null
    const tooltip = [
      `${row.override_value} (override)`,
      attribution,
      row.reason ? `Reason: ${row.reason}` : null,
    ].filter(Boolean).join('\n')
    placeCell(cells, date, hour, {
      // Don't truncate — the override is what the SA typed (e.g. "CCTV REVIEW",
      // "GADC MEETING"). The PayrollGrid cell renders with break-words /
      // whitespace-normal, so longer values wrap to multiple lines instead of
      // being silently sliced to 10 chars.
      label: row.override_value,
      source: 'override',
      bucket: 'admin', // overrides don't change bucket by default; SA can re-classify later
      tooltip,
    })
  }

  // -- Duty shading (display only) --------------------------------
  const shading: PayrollGrid['shading'] = {}
  for (const d of dates) {
    shading[d] = {}
    for (const h of HOURS) shading[d][h] = null
  }
  for (const duty of summary.duties) {
    let t = floorToHourMs(Date.parse(duty.startAt))
    const end = Date.parse(duty.endAt)
    while (t < end) {
      const dt = new Date(t)
      const d = dateKey(dt)
      const h = hourKey(dt)
      if (shading[d] && h in shading[d]) shading[d][h] = 'duty'
      t += 3_600_000
    }
  }

  // -- Per-day ledger numbers (minutes; the grid never counts cells) ----
  const dailyLedger: PayrollGrid['dailyLedger'] = {}
  for (const d of dates) dailyLedger[d] = { workedMins: 0, mcdo: 0, operation: 0, admin: 0 }
  for (const duty of summary.duties) {
    if (dailyLedger[duty.workDate]) dailyLedger[duty.workDate].workedMins += duty.durationMins
  }
  for (const a of summary.activities) {
    const d = dateKey(new Date(a.startAt))
    if (dailyLedger[d]) dailyLedger[d][a.bucket] += a.mins
  }

  return { startDate, endDate, dates, hours: HOURS, cells, shading, dailyLedger, ledger: summary }
}
