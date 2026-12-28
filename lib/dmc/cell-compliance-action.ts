'use server'

// lib/dmc/cell-compliance-action.ts
//
// The lazy "Store & compliance" section of ONE clicked McDonald's DTR cell (guard + date at a detachment): the store's duty hours and
// authorised manhours for the date, the cell's sound-off violations and the guard's UIRs for the duty date. Opt-in: only the
// McDonald's DTR page mounts the section; the Planet Sports / supervisors-portal grids never call this.
//
// Authorization is exactly loadDtrCellSoundoffs's (lib/dmc/cell-scope.ts: gateFor + inScope, per surface) and runs before any read
// (hard rule h13: an action is its own endpoint). A malformed input, an out-of-scope or unreadable detachment returns an error and
// no data. Reads use the caller's own cookie client (RLS) EXCEPT the guard's all-site sound-off anchor rows, which the page itself
// reads with the service role to resolve a night End's work date (lib/dmc/load-soundoff-anchor-rows.ts): only the computed slot and
// a yes/no (is there a day-off sound-off on the date) leave this function, never an out-of-scope row.
// The rules live in pure modules: cell-compliance.ts (violations) and store-duty-info.ts (windows, counts, manhours). The UIR answer
// is read from the database, never re-derived: whether the day is counted from v_uir_shortfall_daily, the linked reports from the ones
// the caller may read (v_uir_duty_day), and a counted day's total from uir_guard_day_counts, which counts UIRs filed at any site
// (lib/uir/guard-day-counts.ts); a day it returns no row for is not counted. Only that number leaves it: a report at another site is
// never linked.
import { createClient } from '@/lib/supabase/server'
import { isNextRedirect } from '@/lib/offline/queue-handlers'
import { gateFor, inScope, isRealDate, type DtrCellSurface } from '@/lib/dmc/cell-scope'
import { computeCellViolations, type CellEntryFacts } from '@/lib/dmc/cell-compliance'
import { shiftWindowIfPost, storeDutyOnDate, type DutyDetachment } from '@/lib/dmc/store-duty-info'
import { soundoffFetchWindow } from '@/lib/dmc/soundoffs-by-guard-date'
import { loadSoundoffAnchorRows } from '@/lib/dmc/load-soundoff-anchor-rows'
import { buildSoundoffSlots, soundoffSlotKey } from '@/lib/dmc/soundoff-slots'
import { selectAllInChunks } from '@/lib/supabase/chunked-in'
import { phtDateOf, todayPHT } from '@/lib/datetime/pht'
import { guardDayCount, loadUirGuardDayCounts } from '@/lib/uir/guard-day-counts'
import type { DtrCellCompliance, DtrCellUir } from '@/lib/dmc/cell-types'
import type { IdofEntry } from '@/types/master-lists'
import { UUID_RE } from '@/lib/uuid'

export type DtrCellComplianceInput = {
  surface: DtrCellSurface
  detachmentId: string
  guardId: string
  /** The cell's work date (YYYY-MM-DD). */
  date: string
}

export type DtrCellComplianceResult =
  | { ok: true; data: DtrCellCompliance }
  | { error: string }

const ERR_DENIED = "You don't have access to this cell. Sign in again or ask an admin for access."
const ERR_INVALID = 'That request was not valid. Reload the page and try again.'
const ERR_FAILED = "Couldn't load the store and compliance details. Try again."

type Parsed = DtrCellComplianceInput

function parseInput(input: unknown): Parsed | null {
  if (typeof input !== 'object' || input === null) return null
  const i = input as Record<string, unknown>
  if (i.surface !== 'reports-sa' && i.surface !== 'supervisor-dmc') return null
  if (typeof i.detachmentId !== 'string' || !UUID_RE.test(i.detachmentId)) return null
  if (typeof i.guardId !== 'string' || !UUID_RE.test(i.guardId)) return null
  if (typeof i.date !== 'string' || !isRealDate(i.date)) return null
  return { surface: i.surface, detachmentId: i.detachmentId.toLowerCase(), guardId: i.guardId.toLowerCase(), date: i.date }
}

/** A read that must not fail quietly (h19): throws the Supabase error, else returns the rows. */
function rows<T>(res: { data: unknown; error: unknown }): T[] {
  if (res.error) throw res.error
  return (res.data ?? []) as T[]
}

/** A counted duty day is "lacking" under 2 UIRs: v_uir_deviations' own rule (`where s.uir_count < 2`, 20260622130001_uir_ci_soft_delete.sql:94-95). */
const UIR_LACKING_BELOW = 2

async function loadUir(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  sb: any,
  p: { guardId: string; detachmentId: string; date: string },
): Promise<DtrCellUir> {
  // v_uir_shortfall_daily only decides whether UIRs are owed on the day; the links come from v_uir_duty_day -> guard_uirs.
  const listQuery = () =>
    sb.from('v_uir_duty_day').select('uir_id', { count: 'exact' }).eq('guard_id', p.guardId).eq('duty_date', p.date).is('deleted_at', null)
      .order('uir_id').limit(50)
  const readList = (res: { data: unknown; error: unknown; count?: number | null }) => {
    const ids = rows<{ uir_id: string }>(res).map((r) => r.uir_id)
    return { ids, listed: typeof res.count === 'number' ? res.count : ids.length }
  }
  // The details read fetches exactly the listed ids WITHOUT a deleted_at filter (the read policy has none), so a report deleted after the
  // list cannot drop its link.
  const detailsOf = (ids: string[]) =>
    ids.length === 0 ? null : sb.from('guard_uirs').select('id, uir_ref, review_status').in('id', ids).order('incident_date', { ascending: true })

  const [shortfall, dutyDay] = await Promise.all([
    sb.from('v_uir_shortfall_daily').select('uir_count').eq('guard_id', p.guardId).eq('detachment_id', p.detachmentId).eq('report_date', p.date),
    listQuery(),
  ])
  const counted = rows<{ uir_count: number | null }>(shortfall)
  let list = readList(dutyDay)
  let details
  let total: number | undefined
  if (counted.length === 0) {
    details = await detailsOf(list.ids)
  } else {
    // A counted day's total is a separate read, so the list is read on both sides of it: the same ids and exact count before and after
    // mean the visible reports did not change around the count, and the three agree. A changed list is tried once more, then refused.
    for (let attempt = 1; ; attempt++) {
      const dayCounts = await loadUirGuardDayCounts(sb, [p.guardId], p.date, p.date)
      const [after, found] = await Promise.all([listQuery(), detailsOf(list.ids)])
      const next = readList(after)
      const before = new Set(list.ids)
      if (next.listed === list.listed && next.ids.length === before.size && next.ids.every((id) => before.has(id))) {
        total = guardDayCount(dayCounts, p.guardId, p.date)
        details = found
        break
      }
      if (attempt === 2) throw new Error('UIR list kept changing while it was counted')
      list = next
    }
  }
  const uirs = details === null
    ? []
    : rows<{ id: string; uir_ref: string | null; review_status: string | null }>(details)
        .map((u) => ({ id: u.id, ref: u.uir_ref ?? null, status: u.review_status ?? 'pending' }))
  // No total (the view does not count the day, or the function returns no row: a start the viewer cannot see cancels it) = not a counted
  // day, and the list's exact count stands.
  const filed = total ?? list.listed
  // A difference of the two totals, so it names no site: the two reads can also put a report on different duty days. A hidden report and a
  // listed report that belongs to another duty day cancel out, so neither line shows.
  const elsewhere = Math.max(0, filed - list.listed)

  if (total !== undefined) return { state: filed < UIR_LACKING_BELOW ? 'lacking' : 'ok', filed, elsewhere, uirs }

  // No counted duty day: either the store's client does not require UIRs on this date, or there is nothing owed (no start). The
  // switch is read from the same map the view joins (uir_required_since_map), not re-derived.
  const map = rows<{ since: string | null }>(await sb.rpc('uir_required_since_map').eq('detachment_id', p.detachmentId))
  const since = map[0]?.since ?? null
  const required = since !== null && (since === '-infinity' || since <= p.date)
  return { state: required ? 'none_owed' : 'not_required', filed, elsewhere, uirs }
}

// authz-ok: delegates to gateFor in lib/dmc/cell-scope.ts, which calls requireSectionView('reports-sa') / requireSupervisorOrAdmin
export async function loadDtrCellCompliance(input: DtrCellComplianceInput): Promise<DtrCellComplianceResult> {
  const parsed = parseInput(input)
  if (!parsed) return { error: ERR_INVALID }
  const { surface, detachmentId, guardId, date } = parsed

  try {
    const gate = await gateFor(surface)
    if (!gate.ok) return { error: ERR_DENIED }

    const supabase = await createClient()
    // The cell's detachment must be in the caller's scope (a McDonald's / Planet Sports store served on the date, own / covered ...).
    const scope = await inScope(supabase, gate, [detachmentId], date)
    if (!scope?.get(detachmentId)) return { error: ERR_DENIED }

    const today = todayPHT()
    const window = soundoffFetchWindow(date, date)
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const sb = supabase as any
    const [detRes, idofs, entryRes, soundoffRes, anchorRows, uir] = await Promise.all([
      sb.from('detachments')
        .select('id, status, start_date, ds_count, ns_count, duty_ds_start, duty_ds_end, duty_ns_start, duty_ns_end, shift_cutoff_time')
        .eq('id', detachmentId)
        .maybeSingle(),
      // Both post types, as the DTR page reads them: the count nets permanent + temporary.
      selectAllInChunks<IdofEntry>([detachmentId], (chunk) =>
        sb.from('idof_entries').select('*').in('detachment_id', chunk).in('post_type', ['permanent', 'temporary'])),
      sb.from('dtr_entries')
        .select('status, shift, time_in, time_out, source, edit_reason_code')
        .eq('guard_id', guardId)
        .eq('detachment_id', detachmentId)
        .eq('work_date', date)
        .maybeSingle(),
      sb.from('guard_soundoffs')
        .select('id, guard_id, detachment_id, type, submitted_at, shift')
        .eq('guard_id', guardId)
        .eq('detachment_id', detachmentId)
        .is('deleted_at', null)
        .gte('submitted_at', window.fromTs)
        .lte('submitted_at', window.toTs),
      loadSoundoffAnchorRows([guardId], window),
      loadUir(sb, { guardId, detachmentId, date }),
    ])
    if (detRes.error) throw detRes.error
    if (entryRes.error) throw entryRes.error
    const det = detRes.data as DutyDetachment | null
    if (!det) return { error: ERR_DENIED }
    const entry = (entryRes.data ?? null) as CellEntryFacts | null
    const soundoffs = rows<{ id: string; guard_id: string; detachment_id: string; type: string; submitted_at: string; shift: string | null }>(soundoffRes)

    // The cell's own sound-offs, slotted exactly like the grid (the work date of a night End is its Start's date).
    const slot = buildSoundoffSlots(soundoffs, anchorRows).get(soundoffSlotKey(guardId, date, detachmentId))
    const start = slot?.start ? { submittedAt: slot.start.submitted_at, shift: slot.start.shift } : null
    const hasDayOffSoundoff = anchorRows.some((r) => r.type === 'day_off' && phtDateOf(r.submitted_at) === date)

    const shiftLabel = entry?.shift === 'NS' || entry?.shift === 'DS' ? entry.shift : (start?.shift === 'NS' || start?.shift === 'DS' ? start.shift : null)
    const duty = storeDutyOnDate(det, idofs, date)
    const ownWindow = shiftLabel ? shiftWindowIfPost(det, idofs, shiftLabel === 'DS' ? 'ds' : 'ns', date) : null
    // A Start filed for the OTHER shift is not judged against this shift's window ("Late by 710 min"); an unlabelled Start still is.
    const startForShift = start && (!start.shift || start.shift === shiftLabel) ? start : null

    const strip = (s: typeof duty.ds) => (s ? { range: s.range, hours: s.hours, count: s.count } : null)
    return {
      ok: true,
      data: {
        duty: { ds: strip(duty.ds), ns: strip(duty.ns), manhoursText: duty.manhoursText },
        ownShift: shiftLabel,
        lateStartUnchecked: ownWindow?.source === 'derived',
        violations: computeCellViolations({ workDate: date, today, entry, start: startForShift, hasDayOffSoundoff, window: ownWindow }),
        uir,
      },
    }
  } catch (e) {
    if (isNextRedirect(e)) throw e
    console.error('[dtr-cell-compliance] load failed', { surface, detachmentId, error: e })
    return { error: ERR_FAILED }
  }
}
