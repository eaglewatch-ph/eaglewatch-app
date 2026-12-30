// lib/manhour/single-post-recon.ts — pure single-post sound-off x DTR reconciler. No DB I/O.
import { photoHref } from '@/lib/storage/media-href'
import { snapHalfMonthRange } from '@/lib/dmc-period'
import { pairSoundoffs, type SoundoffRowMin, type Session } from '@/lib/soundoff/pair'
import { computeTamperRisk } from '@/lib/tamper-risk'

export type FlagCode =
  | 'mismatch' | 'day_off_conflict' | 'missing_start' | 'missing_end' | 'duplicate_soundoff'
  | 'unbacked_dtr' | 'tamper_risk' | 'manual_no_reason' | 'unconfirmed_billed' | 'shift_mismatch'
export type Severity = 'high' | 'medium' | 'low'

export type DtrRow = {
  id: string
  guard_id: string
  guard_name: string | null
  detachment_id: string
  detachment_name: string
  client_name: string | null
  work_date: string
  status: string | null
  shift: 'DS' | 'NS' | null
  time_in: string | null
  time_out: string | null
  hours_worked: number | null
  hours_rendered: number | null
  confirmed_at: string | null
  manually_edited_by: string | null
  edit_reason_code: string | null
  flag_type: string | null
  source: string | null
}
export type SoundoffRow = {
  id: string
  guard_id: string
  guard_name: string | null
  detachment_id: string | null
  type: 'start' | 'end' | 'day_off'
  shift: 'DS' | 'NS' | null
  hours_rendered: number | null
  photo_url: string | null
  latitude: number | null
  longitude: number | null
  submitted_at: string
  submitted_by: string
  work_date: string
}
export type Discrepancy = {
  detachment_id: string
  detachment_name: string
  client_name: string | null
  guard_id: string
  guard_name: string | null
  work_date: string
  shift: 'DS' | 'NS' | null
  flag: FlagCode
  severity: Severity
  detail: string
  soundoffId: string | null
  // Evidence from the backing sound-off (null for unbacked_dtr and when no sound-off is available)
  photoPath: string | null
  latitude: number | null
  longitude: number | null
}

export const FLAG_LABELS: Record<FlagCode, string> = {
  mismatch: 'Hours mismatch',
  day_off_conflict: 'Day-off conflict',
  missing_start: 'Missing time-in',
  missing_end: 'Missing time-out',
  duplicate_soundoff: 'Duplicate sound-off',
  unbacked_dtr: 'No backing sound-off',
  tamper_risk: 'Tamper risk',
  manual_no_reason: 'Edited without reason',
  unconfirmed_billed: 'Billed, unconfirmed',
  shift_mismatch: 'Shift mismatch',
}
export const SEVERITY: Record<FlagCode, Severity> = {
  unbacked_dtr: 'high', manual_no_reason: 'high', duplicate_soundoff: 'high',
  day_off_conflict: 'high', tamper_risk: 'high',
  mismatch: 'medium', missing_start: 'medium', missing_end: 'medium', unconfirmed_billed: 'medium',
  shift_mismatch: 'low',
}
const INTEGRITY_FLAGTYPES = new Set(['mismatch', 'day_off_conflict', 'missing_start', 'missing_end', 'duplicate_soundoff'])

function isBilled(d: DtrRow): boolean {
  return d.status === 'present' || (d.hours_worked ?? 0) > 0 || (d.hours_rendered ?? 0) > 0
}
function periodElapsed(workDate: string, todayIso: string): boolean {
  return snapHalfMonthRange(workDate).to < todayIso
}

// Build sessions keyed by guard|work_date.
function buildSessionIndex(soundoffRows: SoundoffRow[]): {
  sessionsByKey: Map<string, Session[]>
  workDateById: Map<string, string>
} {
  const workDateById = new Map<string, string>()
  const rows: SoundoffRowMin[] = soundoffRows.map((s) => {
    workDateById.set(s.id, s.work_date)
    return {
      id: s.id, type: s.type, shift: s.shift, hours_rendered: s.hours_rendered,
      photo_url: s.photo_url, latitude: s.latitude, longitude: s.longitude,
      submitted_at: s.submitted_at, updated_at: null, detachment_id: s.detachment_id,
      owner_id: s.guard_id, submitted_by: s.submitted_by,
    }
  })
  const ownerById = new Map(soundoffRows.map((s) => [s.guard_id, { id: s.guard_id, full_name: s.guard_name ?? '—', guard_code: null, position: null }]))
  const detachmentById = new Map(soundoffRows.filter((s) => s.detachment_id).map((s) => [s.detachment_id as string, { id: s.detachment_id as string, name: '', city: null }]))
  const sessions = pairSoundoffs({ rows, ownerById, detachmentById, saByDetachment: new Map() })

  const sessionsByKey = new Map<string, Session[]>()
  for (const sess of sessions) {
    if (sess.kind !== 'session') continue
    const anchor = sess.start ?? sess.end
    if (!anchor) continue
    const wd = workDateById.get(anchor.id)
    if (!wd) continue
    const key = `${sess.owner.id}|${wd}`
    if (!sessionsByKey.has(key)) sessionsByKey.set(key, [])
    sessionsByKey.get(key)!.push(sess)
  }
  return { sessionsByKey, workDateById }
}

export function detectDiscrepancies(input: {
  dtrRows: DtrRow[]
  soundoffRows: SoundoffRow[]
  todayIso: string
}): Discrepancy[] {
  const { dtrRows, soundoffRows, todayIso } = input
  const { sessionsByKey } = buildSessionIndex(soundoffRows)

  // Index soundoff evidence by id for O(1) evidence lookups
  const soById = new Map<string, { photoPath: string | null; latitude: number | null; longitude: number | null }>(
    soundoffRows.map((s) => [s.id, { photoPath: photoHref(s.photo_url), latitude: s.latitude, longitude: s.longitude }])
  )

  const out: Discrepancy[] = []
  const base = (d: DtrRow, flag: FlagCode, detail: string, soundoffId: string | null): Discrepancy => {
    const evidence = soundoffId ? (soById.get(soundoffId) ?? null) : null
    return {
      detachment_id: d.detachment_id, detachment_name: d.detachment_name, client_name: d.client_name,
      guard_id: d.guard_id, guard_name: d.guard_name, work_date: d.work_date, shift: d.shift,
      flag, severity: SEVERITY[flag], detail, soundoffId,
      photoPath: evidence?.photoPath ?? null,
      latitude: evidence?.latitude ?? null,
      longitude: evidence?.longitude ?? null,
    }
  }

  for (const d of dtrRows) {
    const key = `${d.guard_id}|${d.work_date}`
    const sessions = sessionsByKey.get(key) ?? []
    // The cell's backing sound-off (start preferred) so flags deep-link to the fix
    // page. Null ONLY when there's genuinely no sound-off behind the billed cell —
    // which is exactly the unbacked_dtr case below.
    const backingSoundoffId = sessions[0]?.start?.id ?? sessions[0]?.end?.id ?? null

    // flags 1–5: pass through the trigger-maintained flag_type (integrity subset only)
    if (d.flag_type && INTEGRITY_FLAGTYPES.has(d.flag_type)) {
      out.push(base(d, d.flag_type as FlagCode, FLAG_LABELS[d.flag_type as FlagCode], backingSoundoffId))
    }
    // flag 8: manually edited with no reason
    if (d.manually_edited_by && !d.edit_reason_code) {
      out.push(base(d, 'manual_no_reason', 'DTR hand-edited off the sound-off with no reason code', backingSoundoffId))
    }
    // flag 9: billed + unconfirmed in an elapsed period
    if (isBilled(d) && !d.confirmed_at && periodElapsed(d.work_date, todayIso)) {
      out.push(base(d, 'unconfirmed_billed', 'Billed hours never confirmed in a closed period', backingSoundoffId))
    }

    // flag 6: billed but no backing start/end session
    if (isBilled(d) && sessions.length === 0) {
      out.push(base(d, 'unbacked_dtr', `Billed (${d.source ?? 'unknown source'}) with no sound-off`, null))
    }

    // flag 7: tamper risk on a backing on-duty sound-off (one per cell, highest severity)
    let tamper: { level: 'high' | 'medium'; reasons: string[]; soundoffId: string } | null = null
    for (const sess of sessions) {
      for (const so of [sess.start, sess.end]) {
        if (!so) continue
        const r = computeTamperRisk({ latitude: so.latitude, longitude: so.longitude, photoUrl: so.photo_url, isOnDuty: true })
        if (r && (!tamper || (r.level === 'high' && tamper.level === 'medium'))) {
          tamper = { level: r.level, reasons: r.reasons, soundoffId: so.id }
        }
      }
    }
    if (tamper) {
      const tamperEvidence = soById.get(tamper.soundoffId) ?? null
      out.push({
        ...base(d, 'tamper_risk', tamper.reasons.join('; '), tamper.soundoffId),
        severity: tamper.level,
        photoPath: tamperEvidence?.photoPath ?? null,
        latitude: tamperEvidence?.latitude ?? null,
        longitude: tamperEvidence?.longitude ?? null,
      })
    }

    // flag 10: shift mismatch (start vs end, or dtr vs session)
    for (const sess of sessions) {
      const startShift = sess.start?.shift ?? null
      const endShift = sess.end?.shift ?? null
      if (startShift && endShift && startShift !== endShift) {
        out.push(base(d, 'shift_mismatch', `Start ${startShift} vs end ${endShift}`, sess.start?.id ?? null))
      } else if (d.shift && sess.shift && d.shift !== sess.shift) {
        out.push(base(d, 'shift_mismatch', `DTR ${d.shift} vs sound-off ${sess.shift}`, sess.start?.id ?? null))
      }
    }
  }
  return out
}

export type OverviewRow = {
  detachment_id: string
  detachment_name: string
  client_name: string | null
  total: number
  byFlag: Partial<Record<FlagCode, number>>
}

export function aggregateOverview(discrepancies: Discrepancy[]): OverviewRow[] {
  const byDet = new Map<string, OverviewRow>()
  for (const x of discrepancies) {
    let row = byDet.get(x.detachment_id)
    if (!row) {
      row = { detachment_id: x.detachment_id, detachment_name: x.detachment_name, client_name: x.client_name, total: 0, byFlag: {} }
      byDet.set(x.detachment_id, row)
    }
    row.total += 1
    row.byFlag[x.flag] = (row.byFlag[x.flag] ?? 0) + 1
  }
  return Array.from(byDet.values()).sort((a, b) => b.total - a.total || a.detachment_name.localeCompare(b.detachment_name))
}
