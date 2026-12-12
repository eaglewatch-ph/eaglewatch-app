// Types and the typed parser for what `sa_territory_apply` returns (PR C). Pure: no I/O, no clock.
//
// The function answers with one jsonb object in a handful of shapes (dry-run diff, refusals, busy, diff_changed, applied, ...).
// The server action never trusts that shape: it goes through `parseApplyOutcome`, which whitelists every field, drops anything
// malformed to `null` (the action then shows the fixed retry line) and never lets function-supplied text reach the screen
// except store/employee names, which the dialog renders as plain text.

import { isUuid } from '@/lib/uuid'

/** Why one proposal row cannot be applied now (`refusals[].code`). */
export const APPLY_REFUSAL_CODES = [
  'store_not_eligible',
  'terminated_store',
  'inactive_target',
  'unresolved',
  'needs_review',
  'conflict',
] as const
export type ApplyRefusalCode = (typeof APPLY_REFUSAL_CODES)[number]

/** One store whose SA changes. `from*` is null for a store with nobody on it. */
export interface ApplyChange {
  detachmentId: string
  storeName: string
  storeCode: string | null
  fromEmployeeId: string | null
  fromName: string | null
  toEmployeeId: string
  toName: string
  /** The store group this store joins with the move (the new SA's kept stores sit there); null / absent = no join. */
  joinGroup?: number | null
}

/** A store the proposal names that already has the proposed SA (skipped, not written). */
export interface ApplyInPlace {
  detachmentId: string
  storeName: string
  storeCode: string | null
}

export interface ApplyRefusal extends ApplyInPlace {
  code: ApplyRefusalCode
  /** Only for `conflict`: who covers the store now, and who covered it when the move was saved. */
  currentEmployeeIds: string[]
  baseEmployeeIds: string[]
}

export interface ApplyCounts {
  storesChanged: number
  storesAlreadyInPlace: number
  diffHash: string
}

export type ApplyOutcome =
  | { kind: 'preview'; diffHash: string; changes: ApplyChange[]; alreadyInPlace: ApplyInPlace[] }
  | { kind: 'refused'; refusals: ApplyRefusal[] }
  | { kind: 'busy' }
  | { kind: 'discarded' }
  | { kind: 'not_found' }
  | { kind: 'diff_changed'; diffHash: string }
  | { kind: 'applied'; result: ApplyCounts; alreadyApplied: boolean }

/** Upper bound on any list we accept from the function: a territory client has a few hundred stores. */
const LIST_MAX = 2000
const DIFF_HASH_RE = /^[0-9a-f]{16,64}$/i

export function isDiffHash(v: unknown): v is string {
  return typeof v === 'string' && DIFF_HASH_RE.test(v)
}

function obj(v: unknown): Record<string, unknown> | null {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null
}

function text(v: unknown): string | null {
  return typeof v === 'string' ? v : null
}

function uuidList(v: unknown): string[] {
  return Array.isArray(v) ? v.filter(isUuid).slice(0, LIST_MAX) : []
}

function nonNegInt(v: unknown): number | null {
  return typeof v === 'number' && Number.isInteger(v) && v >= 0 ? v : null
}

function parseInPlace(v: unknown): ApplyInPlace | null {
  const o = obj(v)
  if (!o || !isUuid(o.detachment_id)) return null
  return { detachmentId: o.detachment_id, storeName: text(o.store_name) ?? 'Unnamed store', storeCode: text(o.store_code) }
}

function parseChange(v: unknown): ApplyChange | null {
  const o = obj(v)
  const base = parseInPlace(v)
  if (!o || !base || !isUuid(o.to_employee_id)) return null
  const from = o.from_employee_id == null ? null : isUuid(o.from_employee_id) ? o.from_employee_id : undefined
  if (from === undefined) return null
  return {
    ...base,
    fromEmployeeId: from,
    fromName: from ? (text(o.from_name) ?? 'Unknown SA') : null,
    toEmployeeId: o.to_employee_id,
    toName: text(o.to_name) ?? 'Unknown SA',
  }
}

function parseRefusal(v: unknown): ApplyRefusal | null {
  const o = obj(v)
  const base = parseInPlace(v)
  if (!o || !base) return null
  const code = (APPLY_REFUSAL_CODES as readonly string[]).includes(o.code as string) ? (o.code as ApplyRefusalCode) : null
  if (!code) return null
  return { ...base, code, currentEmployeeIds: uuidList(o.current_employee_ids), baseEmployeeIds: uuidList(o.base_employee_ids) }
}

/** Parses every element; one malformed element makes the whole list invalid (null), so a half-read diff is never shown. */
function parseList<T>(v: unknown, one: (el: unknown) => T | null): T[] | null {
  if (!Array.isArray(v) || v.length > LIST_MAX) return null
  const out: T[] = []
  for (const el of v) {
    const parsed = one(el)
    if (!parsed) return null
    out.push(parsed)
  }
  return out
}

function parseCounts(v: unknown): ApplyCounts | null {
  const o = obj(v)
  if (!o) return null
  const changed = nonNegInt(o.stores_changed)
  const inPlace = nonNegInt(o.stores_already_in_place)
  if (changed === null || inPlace === null || !isDiffHash(o.diff_hash)) return null
  return { storesChanged: changed, storesAlreadyInPlace: inPlace, diffHash: o.diff_hash }
}

/** The function's jsonb as an `ApplyOutcome`, or null when it is not one of the documented shapes. */
export function parseApplyOutcome(data: unknown): ApplyOutcome | null {
  const o = obj(data)
  if (!o || typeof o.ok !== 'boolean') return null

  if (!o.ok) {
    switch (o.reason) {
      case 'busy':
        return { kind: 'busy' }
      case 'discarded':
        return { kind: 'discarded' }
      case 'not_found':
        return { kind: 'not_found' }
      case 'diff_changed':
        return isDiffHash(o.diff_hash) ? { kind: 'diff_changed', diffHash: o.diff_hash } : null
      case 'refused': {
        const refusals = parseList(o.refusals, parseRefusal)
        return refusals && refusals.length > 0 ? { kind: 'refused', refusals } : null
      }
      default:
        return null
    }
  }

  if (o.status === 'applied' || o.status === 'already_applied') {
    const result = parseCounts(o.result)
    return result ? { kind: 'applied', result, alreadyApplied: o.status === 'already_applied' } : null
  }

  if (o.dry_run === true) {
    const changes = parseList(o.changes, parseChange)
    const alreadyInPlace = parseList(o.already_in_place, parseInPlace)
    if (!changes || !alreadyInPlace || !isDiffHash(o.diff_hash)) return null
    // the planned group joins (absent from an older answer = none); a malformed entry is dropped, it only adds a line to the dialog
    const joinTo = new Map<string, number>()
    for (const j of Array.isArray(o.joins) ? o.joins : []) {
      const jo = obj(j)
      if (jo && isUuid(jo.detachment_id) && typeof jo.to_group === 'number' && Number.isInteger(jo.to_group)) joinTo.set(jo.detachment_id, jo.to_group)
    }
    return {
      kind: 'preview',
      diffHash: o.diff_hash,
      changes: changes.map((c) => (joinTo.has(c.detachmentId) ? { ...c, joinGroup: joinTo.get(c.detachmentId) } : c)),
      alreadyInPlace,
    }
  }
  return null
}

/** Fixed sentences for each refusal code (shown by the dialog; the function's own text is never displayed). */
export const APPLY_REFUSAL_TEXT: Record<ApplyRefusalCode, string> = {
  store_not_eligible: 'This store is no longer an active store of this client.',
  terminated_store: 'This store has been terminated.',
  inactive_target: 'The SA this move names is no longer an active SA.',
  unresolved: 'This move names an SA who is not in the app yet.',
  needs_review: 'This store has an inconsistent SA assignment and needs review first.',
  conflict: "Who covers this store changed after the move was saved. Rebase the proposal's moves.",
}
