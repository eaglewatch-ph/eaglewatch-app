// lib/dmc/soundoff-summary.ts
//
// The ONE place a guard_soundoffs row becomes the SoundoffSummary the DMC cell
// card shows (prior audit snapshot, extension / undertime detail, actor names,
// the reused-photo badge). It was a copy-pasted `toSummary` closure in the
// McDonald's DTR, Planet Sports DTR and supervisors-portal DMC pages; the pages
// shipped every cell's summary in the RSC payload, so the details are now loaded
// for the ONE clicked cell instead (lib/dmc/soundoff-summary-action.ts).
//
//   buildSoundoffSummary    pure: row + already-read context -> summary
//   loadSoundoffSummaries   reads the rows and exactly the auxiliary reads the
//                           pages made, for the given ids only, with the caller's
//                           own (RLS-bound) client
//
// Every read checks its error and THROWS (hard rule h19): a half-loaded summary
// (no extension detail, a missing prior) would render a card that quietly lies.
import { selectAllInChunks } from '@/lib/supabase/chunked-in'
import { loadReusedPhotoSoundoffIds } from '@/lib/soundoff/photo-reuse'
import { addDaysPHT, phtDateOf } from '@/lib/datetime/pht'
import type { SoundoffSummary } from '@/lib/dmc/cell-types'

export type { SoundoffSummary }

/** The guard_soundoffs columns the summary reads. */
export type SoundoffRow = {
  id: string; guard_id: string; detachment_id: string
  type: 'start' | 'end' | 'day_off'; shift: string | null
  hours_rendered: number | null; photo_url: string | null
  photo_source: 'camera' | 'picker' | null; photo_lost_at?: string | null; photo_lost_reason?: string | null
  latitude: number | null; longitude: number | null
  submitted_at: string; updated_at: string | null
  submitted_by: string
  last_edited_by: string | null
  edit_reason_code: string | null; edit_reason_detail: string | null
}

export type AuditRow = { soundoff_id: string; type: string | null; shift: string | null; hours_rendered: number | null; audited_at: string }
export type ExtensionRow = { soundoff_id: string; prescribed_hours: number; actual_hours: number; extension_hours: number }
export type UndertimeRow = { soundoff_id: string; prescribed_hours: number; actual_hours: number; shortage_hours: number }

/** Everything buildSoundoffSummary needs besides the row itself. */
export type SoundoffSummaryContext = {
  /** Most recent prior audit snapshot per soundoff id. */
  priorBySoundoffId: ReadonlyMap<string, AuditRow>
  extensionBySoundoffId: ReadonlyMap<string, ExtensionRow>
  undertimeBySoundoffId: ReadonlyMap<string, UndertimeRow>
  /** employees.full_name by auth user id (submitter / last editor). */
  nameByUserId: ReadonlyMap<string, string>
  /** Ids whose photo also sits on another live sound-off of the same guard. */
  reusedPhotoIds: ReadonlySet<string>
  /** The sound-off's detachment's configured duty end times ('HH:MM' or 'HH:MM:SS'), when set. */
  dutyDsEnd: string | null
  dutyNsEnd: string | null
}

/**
 * Pure. `workDate` anchors an NS end that crosses midnight (the grid's date); it falls back to
 * the PHT date of the submission. Output is byte-for-byte what the three pages' `toSummary` built.
 */
export function buildSoundoffSummary(
  s: SoundoffRow | null,
  ctx: SoundoffSummaryContext,
  workDate?: string,
): SoundoffSummary | null {
  if (!s) return null
  const prior = ctx.priorBySoundoffId.get(s.id) ?? null
  const ext = ctx.extensionBySoundoffId.get(s.id) ?? null
  const und = ctx.undertimeBySoundoffId.get(s.id) ?? null

  // P1b: compute minutesPastEnd when the detachment has duty_*_end configured.
  let minutesPastEnd: number | null = null
  let scheduledEndIso: string | null = null
  let actualOutIso: string | null = null
  if (s.type === 'end' && ext) {
    const shift = (s.shift === 'DS' || s.shift === 'NS') ? s.shift : null
    const endTimeStr = shift === 'DS' ? ctx.dutyDsEnd : shift === 'NS' ? ctx.dutyNsEnd : null
    if (endTimeStr) {
      const baseDate = workDate ?? phtDateOf(s.submitted_at)
      const endHH = parseInt(endTimeStr.split(':')[0] ?? '0', 10)
      const isNsNextDay = shift === 'NS' && endHH < 12
      const endDateStr = isNsNextDay ? addDaysPHT(baseDate, 1) : baseDate
      const padded = endTimeStr.length === 5 ? endTimeStr + ':00' : endTimeStr
      scheduledEndIso = `${endDateStr}T${padded}+08:00`
      actualOutIso = s.submitted_at
      const diffMs = new Date(actualOutIso).getTime() - new Date(scheduledEndIso).getTime()
      minutesPastEnd = diffMs > 0 ? Math.round(diffMs / 60000) : null
    }
  }

  return {
    id: s.id,
    type: s.type,
    shift: (s.shift === 'DS' || s.shift === 'NS') ? s.shift : null,
    hoursRendered: s.hours_rendered,
    photoUrl: s.photo_url,
    photoSource: s.photo_source ?? null,
    photoLostAt: s.photo_lost_at ?? null,
    photoLostReason: s.photo_lost_reason ?? null,
    photoReused: ctx.reusedPhotoIds.has(s.id),
    latitude: s.latitude,
    longitude: s.longitude,
    submittedAt: s.submitted_at,
    updatedAt: s.updated_at,
    submittedById: s.submitted_by,
    submittedByName: s.submitted_by ? ctx.nameByUserId.get(s.submitted_by) ?? null : null,
    lastEditedById: s.last_edited_by,
    lastEditedByName: s.last_edited_by ? ctx.nameByUserId.get(s.last_edited_by) ?? null : null,
    editReasonCode: s.edit_reason_code,
    editReasonDetail: s.edit_reason_detail,
    prior: prior ? {
      type: (prior.type === 'start' || prior.type === 'end' || prior.type === 'day_off') ? prior.type : null,
      shift: (prior.shift === 'DS' || prior.shift === 'NS') ? prior.shift : null,
      hoursRendered: prior.hours_rendered,
    } : null,
    extensionDetail: ext ? {
      prescribed: ext.prescribed_hours,
      actual: ext.actual_hours,
      extensionHours: ext.extension_hours,
      scheduledEndIso,
      actualOutIso,
      minutesPastEnd,
    } : null,
    undertimeDetail: und ? { prescribed: und.prescribed_hours, actual: und.actual_hours, shortageHours: und.shortage_hours } : null,
  }
}

/** A read behind a summary failed. Carries only a label and PostgREST's code, never row data. */
export class SoundoffSummaryReadError extends Error {
  code?: string
  constructor(what: string, code?: string) {
    super(`soundoff summary read failed: ${what}`)
    this.name = 'SoundoffSummaryReadError'
    this.code = code
  }
}

const SOUNDOFF_COLUMNS =
  'id, guard_id, detachment_id, type, shift, hours_rendered, photo_url, photo_source, photo_lost_at, photo_lost_reason, latitude, longitude, submitted_at, updated_at, submitted_by, last_edited_by, edit_reason_code, edit_reason_detail'

export type SoundoffSummariesResult =
  | { ok: true; summaries: Map<string, SoundoffSummary> }
  | { ok: false; reason: 'not_found' | 'denied' }

/**
 * Summaries for `soundoffIds`, keyed by id. `supabase` is the caller's own cookie/RLS client. Throws on
 * any failed read.
 *
 * The rows are read FIRST (live rows only: deleted_at is null), and `authorize` is asked about every
 * distinct detachment among them BEFORE any auxiliary read, so nothing about an out-of-scope sound-off is
 * loaded. A grid slots sound-offs into a cell by guard + anchored work date + detachment
 * (lib/dmc/soundoff-slots), so a cell carries only its OWN store's sound-offs. Scope is still judged per
 * sound-off, not against the cell's detachment: the ids are posted by the client, and legacy rows can put a
 * guard at two stores on one date.
 * `detachment` (the CELL's) only supplies the duty end times for minutesPastEnd, as the old per-block
 * toSummary did. A missing id (deleted / never existed / hidden by RLS) is 'not_found'; nothing is returned
 * unless every id was found and authorized.
 */
export async function loadSoundoffSummaries(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  supabase: any,
  opts: {
    soundoffIds: string[]
    workDate: string
    detachment: { duty_ds_end: string | null; duty_ns_end: string | null }
    authorize: (soundoffDetachmentIds: string[]) => Promise<boolean>
  },
): Promise<SoundoffSummariesResult> {
  const ids = [...new Set(opts.soundoffIds)]
  if (ids.length === 0) return { ok: true, summaries: new Map() }

  const soundoffRes = await supabase
    .from('guard_soundoffs')
    .select(SOUNDOFF_COLUMNS)
    .in('id', ids)
    .is('deleted_at', null)
  if (soundoffRes.error) throw new SoundoffSummaryReadError('guard_soundoffs', soundoffRes.error.code)
  const rows = (soundoffRes.data ?? []) as SoundoffRow[]
  if (rows.length !== ids.length) return { ok: false, reason: 'not_found' }
  if (!(await opts.authorize([...new Set(rows.map((r) => r.detachment_id))]))) return { ok: false, reason: 'denied' }

  const rowIds = rows.map((r) => r.id)
  const actorIds = [...new Set(rows.flatMap((r) => [r.last_edited_by, r.submitted_by]).filter((v): v is string => !!v))]

  // selectAllInChunks pages each read to completion and THROWS on an error (unlike selectInChunks,
  // which drops a failed chunk). Most-recent-first so the first audit row per soundoff is its prior.
  const [auditData, extData, undData, actorRows, reusedPhotoIds] = await Promise.all([
    selectAllInChunks<AuditRow>(rowIds, (chunk) =>
      supabase
        .from('guard_soundoff_audit')
        .select('soundoff_id, type, shift, hours_rendered, audited_at')
        .in('soundoff_id', chunk)
        .order('audited_at', { ascending: false })),
    selectAllInChunks<ExtensionRow>(rowIds, (chunk) =>
      supabase
        .from('duty_extensions')
        .select('soundoff_id, prescribed_hours, actual_hours, extension_hours')
        .in('soundoff_id', chunk)),
    selectAllInChunks<UndertimeRow>(rowIds, (chunk) =>
      supabase
        .from('undertime_reports')
        .select('soundoff_id, prescribed_hours, actual_hours, shortage_hours')
        .in('soundoff_id', chunk)),
    selectAllInChunks<{ user_id: string; full_name: string | null }>(actorIds, (chunk) =>
      supabase
        .from('employees')
        .select('user_id, full_name')
        .in('user_id', chunk)),
    // "Reused photo" badge (see lib/soundoff/photo-reuse.ts); throws on a failed read.
    loadReusedPhotoSoundoffIds(supabase, rows),
  ])

  const priorBySoundoffId = new Map<string, AuditRow>()
  for (const r of auditData) if (!priorBySoundoffId.has(r.soundoff_id)) priorBySoundoffId.set(r.soundoff_id, r)
  const extensionBySoundoffId = new Map<string, ExtensionRow>()
  for (const r of extData) extensionBySoundoffId.set(r.soundoff_id, r)
  const undertimeBySoundoffId = new Map<string, UndertimeRow>()
  for (const r of undData) undertimeBySoundoffId.set(r.soundoff_id, r)
  const nameByUserId = new Map<string, string>()
  for (const r of actorRows) if (r.user_id) nameByUserId.set(r.user_id, r.full_name ?? '')

  const ctx: SoundoffSummaryContext = {
    priorBySoundoffId, extensionBySoundoffId, undertimeBySoundoffId, nameByUserId, reusedPhotoIds,
    dutyDsEnd: opts.detachment.duty_ds_end,
    dutyNsEnd: opts.detachment.duty_ns_end,
  }
  const summaries = new Map<string, SoundoffSummary>()
  for (const row of rows) {
    const summary = buildSoundoffSummary(row, ctx, opts.workDate)
    if (summary) summaries.set(row.id, summary)
  }
  return { ok: true, summaries }
}
