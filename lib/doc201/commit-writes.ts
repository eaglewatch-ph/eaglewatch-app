// Shaping a stored import plan into the payloads of `doc201_apply_import_writes`.
//
// The database function writes a record (or licence) AND its history event in
// one transaction, so "the write landed" and "the event exists" cannot come
// apart after a crash. That only works if each event travels WITH its write:
// this module pairs them up and splits the result into calls small enough for
// one request. Pure, no I/O.
import type { Doc201EventWrite, Doc201LicenseWrite, Doc201RecordWrite } from './diff'

/** Most items (writes + events) one apply call carries. */
export const COMMIT_CHUNK_ITEMS = 1000
/** Most renewal-submission ids one confirmation-only call carries. */
export const COMMIT_CONFIRM_CHUNK_IDS = 200

export interface BoundEvent {
  kind: Doc201EventWrite['kind']
  oldExpiry: string | null
  newExpiry: string | null
}

/** A record write as sent to the function. `prevExpiry` is ABSENT (not null)
 *  for a plan staged before the field existed: the function reads "key absent"
 *  as the legacy unconditional write. */
export type BoundRecordWrite = Doc201RecordWrite & { event?: BoundEvent }
/** A licence write's event also names its document type: the function uses it
 *  (else the call's lescTypeId) as the event's type, and drops a licence event
 *  that has neither. This covers plans staged before lescTypeId existed. */
export type BoundLicenseWrite = Doc201LicenseWrite & { event?: BoundEvent & { documentTypeId: string } }

export interface BindablePlan {
  recordWrites: Doc201RecordWrite[]
  licenseWrites?: Doc201LicenseWrite[]
  events: Doc201EventWrite[]
  /** The LESC document type id recorded at staging. Absent on a plan staged
   *  before this field existed. */
  lescTypeId?: string | null
}

export interface BoundPlan {
  recordWrites: BoundRecordWrite[]
  licenseWrites: BoundLicenseWrite[]
  /** Events with no write of their own (e.g. newly_expired on an unchanged date). */
  unboundEvents: Doc201EventWrite[]
  /** The LESC type id to send: the staged one, else the one the plan's own
   *  licence events name (never re-resolved from the database), else null. */
  lescTypeId: string | null
}

const toBound = (e: Doc201EventWrite): BoundEvent => ({ kind: e.kind, oldExpiry: e.oldExpiry, newExpiry: e.newExpiry })

/**
 * Attach each plan event to the write it describes.
 *  - A record event binds to the record write with the same employee and type.
 *  - A licence event binds to that employee's licence write: by `plan.lescTypeId`
 *    when staged, else (a plan from before the field) as the employee's event
 *    whose type is not one of `recordTypeIds`.
 * An event with no matching write stays unbound. A licence event is never left
 * unbound while its employee has a licence write.
 */
export function bindPlanEvents(plan: BindablePlan, recordTypeIds: readonly string[]): BoundPlan {
  const recordTypes = new Set(recordTypeIds)
  const licenseWrites = plan.licenseWrites ?? []
  const licenceEmployees = new Set(licenseWrites.map((w) => w.employeeId))
  const recordKeys = new Set(plan.recordWrites.map((w) => `${w.employeeId}:${w.documentTypeId}`))

  const recordEvents = new Map<string, Doc201EventWrite>()
  const licenceEvents = new Map<string, Doc201EventWrite>()
  const unboundEvents: Doc201EventWrite[] = []
  let inferredLescTypeId: string | null = null

  for (const e of plan.events) {
    const key = `${e.employeeId}:${e.documentTypeId}`
    const isLicence = plan.lescTypeId
      ? e.documentTypeId === plan.lescTypeId
      : !recordTypes.has(e.documentTypeId)
    if (isLicence) {
      if (licenceEmployees.has(e.employeeId) && !licenceEvents.has(e.employeeId)) {
        licenceEvents.set(e.employeeId, e)
        inferredLescTypeId ??= e.documentTypeId
        continue
      }
    } else if (recordKeys.has(key) && !recordEvents.has(key)) {
      recordEvents.set(key, e)
      continue
    }
    unboundEvents.push(e)
  }

  return {
    recordWrites: plan.recordWrites.map((w) => {
      const e = recordEvents.get(`${w.employeeId}:${w.documentTypeId}`)
      return e ? { ...w, event: toBound(e) } : { ...w }
    }),
    licenseWrites: licenseWrites.map((w) => {
      const e = licenceEvents.get(w.employeeId)
      return e ? { ...w, event: { ...toBound(e), documentTypeId: e.documentTypeId } } : { ...w }
    }),
    unboundEvents,
    lescTypeId: plan.lescTypeId || inferredLescTypeId,
  }
}

/** The variable part of one apply call (the caller adds batch id, claim, user, LESC type). */
export interface CommitCall {
  recordWrites: BoundRecordWrite[]
  licenseWrites: BoundLicenseWrite[]
  events: Doc201EventWrite[]
  confirmSubmissionIds: string[]
  /** The staging fence of each id in `confirmSubmissionIds` that has one (`updated_at` text as staged). Omitted when none has: a plan staged by an
   *  older deploy is unfenced, so a restarted Finish confirms it as before. */
  confirmSubmissionFences?: Record<string, string>
  /** A clear-only replay (#2629): clear the markers of these submissions when their status allows it; confirms nothing. */
  clearMarkerSubmissionIds?: string[]
}

export const emptyCall = (): CommitCall => ({ recordWrites: [], licenseWrites: [], events: [], confirmSubmissionIds: [] })

/**
 * Split a bound plan into ordered calls: write chunks (record then licence
 * writes, each with its event), then unbound-event chunks, then
 * confirmation-only chunks. No call carries more than COMMIT_CHUNK_ITEMS
 * writes/events or COMMIT_CONFIRM_CHUNK_IDS ids. Confirmations never ride with
 * writes, so a plan that only confirms renewals still confirms them.
 */
export function chunkCommitCalls(
  bound: Pick<BoundPlan, 'recordWrites' | 'licenseWrites' | 'unboundEvents'>,
  confirmedSubmissionIds: readonly string[],
  confirmedSubmissionFences?: Readonly<Record<string, string>>,
): CommitCall[] {
  const calls: CommitCall[] = []

  let cur = emptyCall()
  let size = 0
  const flush = () => { if (size > 0) calls.push(cur); cur = emptyCall(); size = 0 }
  for (const w of bound.recordWrites) {
    cur.recordWrites.push(w)
    if (++size >= COMMIT_CHUNK_ITEMS) flush()
  }
  for (const w of bound.licenseWrites) {
    cur.licenseWrites.push(w)
    if (++size >= COMMIT_CHUNK_ITEMS) flush()
  }
  flush()

  for (let i = 0; i < bound.unboundEvents.length; i += COMMIT_CHUNK_ITEMS) {
    calls.push({ ...emptyCall(), events: bound.unboundEvents.slice(i, i + COMMIT_CHUNK_ITEMS) })
  }
  for (let i = 0; i < confirmedSubmissionIds.length; i += COMMIT_CONFIRM_CHUNK_IDS) {
    const ids = confirmedSubmissionIds.slice(i, i + COMMIT_CONFIRM_CHUNK_IDS)
    const fenced = ids.filter((id) => confirmedSubmissionFences?.[id] !== undefined)
    calls.push({
      ...emptyCall(),
      confirmSubmissionIds: ids,
      ...(fenced.length > 0 ? { confirmSubmissionFences: Object.fromEntries(fenced.map((id) => [id, confirmedSubmissionFences![id]])) } : {}),
    })
  }
  return calls
}
