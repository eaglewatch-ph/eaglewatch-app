// lib/sa-payroll/corrections/rules.ts
// CLIENT-SAFE (no node:crypto, no server imports, no I/O, no clock reads: `nowMs` is passed in).
// The correction rules for an open duty. SQL twins (Tasks 3-5) mirror these and read the same
// golden.json; the fingerprint lives in the server-only ./fingerprint.

import { DAY24_MS } from '../duty-ledger'
import type { CorrectionKind, CorrectionProposal, GuardChange, OpenKind, RuleCode, SoundoffRow } from './types'

export const H = 3_600_000
export const CORRECT_TIME_MAX_SHIFT_MS = 48 * H
/** The engine's own constant (it pairs when `ev.t - open.t <= DAY24_MS`): imported, never re-typed. */
export const ADD_EVENT_MAX_GAP_MS = DAY24_MS
export const REASON_MAX = 500

/** Which fixes are offered for which open duty (the spec's table; SQL repeats it as defence in depth). */
export const KINDS_FOR_OPEN: Record<OpenKind, readonly CorrectionKind[]> = {
  unpaired_start: ['add_end', 'correct_time', 'mark_day_off', 'trash'],
  orphan_end: ['add_start', 'correct_time', 'trash'],
}

const TIME_KINDS: readonly CorrectionKind[] = ['correct_time', 'add_end', 'add_start']

/** The only way sound-off rows reach the engine: normalizeSoundoffRows discards deleted_at, so a hypothetical
 *  Trash must be filtered out HERE or the trashed Start stays open and would_worsen refuses every Trash. */
export function engineSoundoffs<T extends { deleted_at: string | null }>(rows: readonly T[]): T[] {
  return rows.filter((r) => !r.deleted_at)
}

/** Target snapshot format (ms precision, ISO Z) — compared by SQL sa_soundoff_image_ms. */
export function soundoffImageMs(r: SoundoffRow) {
  return {
    id: r.id,
    submitted_at: new Date(Date.parse(r.submitted_at)).toISOString(),
    type: r.type,
    status: r.status,
    shift: r.shift,
    deleted: r.deleted_at !== null,
  }
}

/** Instants whose padded windows a proposal touches: time kinds the old AND the new instant, the rest only the old. */
export function windowTimestamps(target: SoundoffRow, proposedAt: string | null): string[] {
  return proposedAt ? [target.submitted_at, proposedAt] : [target.submitted_at]
}

export type ValidateInput = {
  proposal: CorrectionProposal
  target: SoundoffRow | null
  /** Every sound-off of this SA in the affected windows (deleted rows included). */
  rows: SoundoffRow[]
  /** What the engine reports for the target; null = it is not an open duty (any more). */
  openKind: OpenKind | null
  /** From splitOnDutyNow (structural), never from an age check. */
  onDutyNow: boolean
  nowMs: number
}

export type ValidateResult = { ok: true } | { ok: false; code: RuleCode; message: string }

const no = (code: RuleCode, message: string): ValidateResult => ({ ok: false, code, message })

/** First failure wins. Messages are short and PHT-free (the dialog formats times itself). */
export function validateProposal(i: ValidateInput): ValidateResult {
  const { proposal: p, target, rows, openKind, onDutyNow, nowMs } = i

  const reason = p.reason.trim()
  if (reason.length === 0) return no('reason_required', 'Give a reason for the correction.')
  if (reason.length > REASON_MAX) return no('reason_too_long', `Keep the reason to ${REASON_MAX} characters or fewer.`)

  if (!target || target.deleted_at) return no('target_missing', 'That sound-off no longer exists.')
  if (target.sa_id !== p.saId) return no('wrong_sa', 'That sound-off belongs to another SA.')

  if (openKind === null) return no('not_open', 'That duty is no longer open, so there is nothing to fix.')
  if (!KINDS_FOR_OPEN[openKind].includes(p.kind)) return no('kind_not_offered', 'That fix is not available for this kind of open duty.')
  if (p.kind === 'add_end' && onDutyNow) return no('on_duty_now', 'This SA is still on duty, so an End cannot be added yet.')

  const needsTime = TIME_KINDS.includes(p.kind)
  if (needsTime && p.proposedAt === null) return no('time_required', 'Enter the time.')
  if (!needsTime && p.proposedAt !== null) return no('time_not_allowed', 'This fix does not take a time.')

  if (p.proposedAt !== null) {
    const at = Date.parse(p.proposedAt)
    if (!Number.isFinite(at)) return no('time_required', 'Enter a valid time.')
    if (at > nowMs) return no('time_in_future', 'The time cannot be in the future.')

    const t = Date.parse(target.submitted_at)
    if (p.kind === 'correct_time') {
      if (at === t) return no('time_unchanged', 'That is the time already recorded.')
      if (Math.abs(at - t) > CORRECT_TIME_MAX_SHIFT_MS) return no('time_out_of_range', 'A time can move by at most 48 hours.')
    } else if (p.kind === 'add_end') {
      if (at <= t) return no('end_not_after_start', 'The End must be after the Start.')
      if (at - t > ADD_EVENT_MAX_GAP_MS) return no('gap_too_long', 'The End must be within 24 hours of the Start, or it could never pair.')
    } else if (p.kind === 'add_start') {
      if (at >= t) return no('start_not_before_end', 'The Start must be before the End.')
      if (t - at > ADD_EVENT_MAX_GAP_MS) return no('gap_too_long', 'The Start must be within 24 hours before the End, or it could never pair.')
    }

    // The target is excluded for correct_time so the rule never depends on the unchanged-time check above (SQL twin may order them differently).
    const clash = rows.some((r) =>
      r.sa_id === p.saId && !r.deleted_at && Date.parse(r.submitted_at) === at && !(p.kind === 'correct_time' && r.id === target.id))
    if (clash) return no('time_clash', 'This SA already has a sound-off at exactly that time.')
  }

  return { ok: true }
}

/**
 * Applies a proposal OR a guarded write (Edit / retag / Trash-many) to a copy of `rows` (never mutates). A trashed row
 * STAYS in the array with deleted_at set (the fingerprint hashes it); engineSoundoffs() drops it before the engine.
 * Throws when a named row is not in `rows`, a time kind has no proposedAt, or a guarded write is malformed (an Edit that
 * contradicts type/status, a retag that is not two live Starts in order, an empty trash list) — validateProposal and the
 * actions' own shape checks run first. An added row copies the target's other fields (it is of the same shape), then
 * overrides the identity.
 */
export function hypotheticalRows<T extends SoundoffRow>(rows: T[], p: CorrectionProposal | GuardChange, o: { newId: string; nowIso: string }): T[] {
  if (p.kind === 'edit' || p.kind === 'retag' || p.kind === 'trash_many') return guardedRows(rows, p, o.nowIso)
  const target = rows.find((r) => r.id === p.soundoffId)
  if (!target) throw new Error('hypotheticalRows: target is not in rows')
  if (TIME_KINDS.includes(p.kind) && p.proposedAt === null) throw new Error('hypotheticalRows: proposedAt is required for this kind')
  const at = p.proposedAt as string

  switch (p.kind) {
    case 'correct_time':
      return rows.map((r) => (r.id === target.id ? { ...r, submitted_at: at } : r))
    case 'add_end':
      return [...rows, { ...target, id: o.newId, sa_id: p.saId, submitted_at: at, type: 'end', status: 'on_duty', shift: target.shift, deleted_at: null }]
    case 'add_start':
      return [...rows, { ...target, id: o.newId, sa_id: p.saId, submitted_at: at, type: 'start', status: 'on_duty', shift: target.shift, deleted_at: null }]
    case 'mark_day_off':
      return rows.map((r) => (r.id === target.id ? { ...r, type: 'day_off', status: 'day_off', shift: null } : r))
    case 'trash':
      return rows.map((r) => (r.id === target.id ? { ...r, deleted_at: o.nowIso } : r))
  }
}

const statusOfType = (t: SoundoffRow['type']): SoundoffRow['status'] => (t === 'day_off' ? 'day_off' : 'on_duty')

function liveRow<T extends SoundoffRow>(rows: T[], id: string): T {
  const r = rows.find((x) => x.id === id)
  if (!r) throw new Error('hypotheticalRows: a named row is not in rows')
  if (r.deleted_at) throw new Error('hypotheticalRows: a named row is already trashed')
  return r
}

function guardedRows<T extends SoundoffRow>(rows: T[], c: GuardChange, nowIso: string): T[] {
  switch (c.kind) {
    case 'edit': {
      const target = liveRow(rows, c.soundoffId)
      const type = c.patch.type ?? target.type
      const status = statusOfType(type)
      // the engine reads `status` for day-offs and `type` for the pairing stream: a row where they disagree is not a shape the app writes
      if (c.patch.status !== undefined && c.patch.status !== status) throw new Error('hypotheticalRows: edit type and status disagree')
      const shift = c.patch.shift !== undefined ? c.patch.shift : target.shift
      return rows.map((r) => (r.id === target.id ? { ...r, type, status, shift } : r))
    }
    case 'retag': {
      const earlier = liveRow(rows, c.earlierId)
      const later = liveRow(rows, c.laterId)
      if (earlier.id === later.id || earlier.sa_id !== later.sa_id) throw new Error('hypotheticalRows: retag needs two rows of one SA')
      if (earlier.type !== 'start' || later.type !== 'start') throw new Error('hypotheticalRows: retag needs two Starts')
      if (!(Date.parse(earlier.submitted_at) < Date.parse(later.submitted_at))) throw new Error('hypotheticalRows: retag needs the earlier row first')
      // tagAsStartEnd: the earlier row stays the Start, the later becomes the End (on duty, shift kept)
      return rows.map((r) => (r.id === later.id ? { ...r, type: 'end', status: 'on_duty' } : r))
    }
    case 'trash_many': {
      if (c.ids.length === 0) throw new Error('hypotheticalRows: nothing to trash')
      const ids = new Set(c.ids)
      for (const id of ids) liveRow(rows, id)
      return rows.map((r) => (ids.has(r.id) ? { ...r, deleted_at: nowIso } : r))
    }
  }
}

/** Instants whose padded windows a guarded write touches (feed to affectedWindows, then load the canonical rows).
 *  Edit / retag / Trash never move an instant, so these are the named rows' own times. `rows` = the rows the caller
 *  already read for the named ids. Throws on a row not in `rows`. */
export function guardChangeTimestamps(rows: readonly SoundoffRow[], c: GuardChange): string[] {
  const ids = c.kind === 'edit' ? [c.soundoffId] : c.kind === 'retag' ? [c.earlierId, c.laterId] : c.ids
  return ids.map((id) => {
    const r = rows.find((x) => x.id === id)
    if (!r) throw new Error('guardChangeTimestamps: a named row is not in rows')
    return r.submitted_at
  })
}
