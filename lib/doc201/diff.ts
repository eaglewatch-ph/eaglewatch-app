import { crossedReminderTiers } from '@/lib/employees/documents-pure'
import { zeroPerTypeStats } from './expiry'
import { DOC201_DOC_KEYS, type Doc201DocKey, type Doc201OptionalColumnKey, type Doc201ParsedRow, type Doc201BatchStats, type Doc201ImportSource, type Doc201TrackerDateKeptRow } from './types'

export interface Doc201MatchedRow {
  employeeId: string
  row: Doc201ParsedRow
}
export interface Doc201DiffInput {
  matched: Doc201MatchedRow[]
  /** key = `${employeeId}:${documentTypeId}`. PRESENCE marks that an
   *  employee_document_records row already exists (existence-aware — includes
   *  rows whose expiry_date is NULL); the value is that row's expiry (or null).
   *  Distinguishing "no record" (absent) from "record with null expiry"
   *  (present→null) is what keeps a pre-existing null-expiry row from being
   *  mis-classified as an insert that violates the unique constraint. */
  currentByKey: Map<string, string | null>
  /** doc key → document_types.id (resolved by caller). */
  typeIdByKey: Record<Doc201DocKey, string>
  /** `document_types.id` for `security_license`. LESC's expiry lives on
   *  employees, but the type row still exists — so LESC can key into the same
   *  renewal maps and emit the same events as the record-backed types. */
  lescTypeId?: string
  /** employeeId → current employees.license_expiry_date (null = column blank).
   *  Absence from the map means the employee wasn't loaded, not "no licence". */
  currentLicenseByEmployee?: Map<string, string | null>
  /** doc key → that type's reminder_days (e.g. [60,30,7]) from document_types. */
  reminderDaysByType: Record<Doc201DocKey, number[]>
  /** import "today" as YYYY-MM-DD (file date). */
  today: string
  /** file_date of the most recent prior committed batch, or null (first import). */
  previousImportDate: string | null
  /** Pending renewal submissions keyed `${employeeId}:${documentTypeId}` —
   *  the commit passes these so HR's file can auto-confirm them. */
  /** `updatedAt` is the submission's `updated_at` exactly as PostgREST returned it (verbatim text): the staging fence (see
   *  Doc201DiffResult.confirmedSubmissionFences). Absent when the caller has none. */
  pendingByKey?: Map<string, { submissionId: string; proposedExpiry: string; updatedAt?: string }>
  /** Approved-renewal expiries keyed the same way. When the record's current
   *  expiry equals this value and the file shows an OLDER date, the write is
   *  skipped and surfaced as a reconciliation conflict instead of silently
   *  undoing a verified scan. */
  approvedExpiryByKey?: Map<string, string>
  /** Optional columns the source file did not carry. Every incoming value for
   *  such a column is null by construction, so it must not be counted as a cell
   *  that "went blank" — the file never had a cell to blank. Nothing else about
   *  the diff changes (writes were already skipped on null). */
  absentOptionalColumns?: readonly Doc201OptionalColumnKey[]
  /** Where the file came from; a tracker-sheet file is never held. Default: the old system. */
  source?: Doc201ImportSource
  /** Dates HR's tracker sheet corrected, keyed `${employeeId}:${documentTypeId}` (record types only: the tracker load does
   *  not write the licence). A record is protected only while it still holds `expiry`. */
  trackerByKey?: Map<string, { expiry: string; replacedExpiry: string | null }>
  /** Held rows the person ticked "use the file's date" on. Void when the record no longer holds `existing` or the file row
   *  now carries a date other than `incoming`. */
  acceptedHeld?: ReadonlyArray<{ key: string; existing: string; incoming: string }>
}
/** A protected date the file disagrees with: nothing is written. */
export type Doc201TrackerDateKept = Pick<Doc201TrackerDateKeptRow, 'employeeId' | 'documentTypeId' | 'existing' | 'incoming' | 'kind'>
export interface Doc201RecordWrite {
  employeeId: string
  documentTypeId: string
  expiry: string
  op: 'insert' | 'update'
  /** reminded_thresholds to stamp on the record = the tiers this expiry has
   *  ALREADY crossed as of the import date (incl. -1 when already expired). This
   *  makes the document reminder sweep treat imported records as already-notified
   *  for past/current tiers, so a bulk historical import never floods — only
   *  genuinely-future tier crossings (as time passes) will fire. For a renewal to
   *  a future date this is [] (reminders re-arm), matching the canonical writer. */
  remindedThresholds: number[]
  /** update ops: the expiry the diff saw (null = the record had none). The
   *  commit only overwrites a row that still holds this value (or already holds
   *  the target), so a Finish run days after the plan was staged cannot undo an
   *  edit or renewal made in between. Absent on a plan staged by an earlier
   *  deploy — those replay unconditionally, as before. */
  prevExpiry?: string | null
}
export interface Doc201EventWrite {
  employeeId: string
  documentTypeId: string
  kind: 'renewed' | 'newly_expired' | 'new_record'
  oldExpiry: string | null
  newExpiry: string | null
}
/** An expiry the file moves EARLIER than the one on record, written anyway
 *  (HR's file is the source of truth). Surfaced as a warning so the owner can
 *  check with HR; never includes approved-renewal conflicts (those are skipped
 *  and listed as Doc201RenewalConflict instead). */
export interface Doc201EarlierDate {
  employeeId: string
  documentTypeId: string
  /** The expiry on record before this import. */
  existing: string
  /** The earlier expiry the file carries (the value that is saved). */
  incoming: string
}
export interface Doc201RenewalConflict {
  employeeId: string
  documentTypeId: string
  /** The record's current expiry (came from an approved renewal). */
  existing: string
  /** HR file's older expiry — the write that was skipped. */
  incoming: string
}
/** A pending write to employees.license_expiry_date. Separate from
 *  Doc201RecordWrite because the destination is a column on `employees`, not a
 *  row in employee_document_records — see DOC201_LESC_HEADER_MATCHER. */
export interface Doc201LicenseWrite {
  employeeId: string
  expiry: string
  /** The licence expiry the diff saw (null = none on file). Same guard and same
   *  legacy-plan rule as Doc201RecordWrite.prevExpiry. */
  prevExpiry?: string | null
}

export interface Doc201DiffResult {
  recordWrites: Doc201RecordWrite[]
  /** employees.license_expiry_date writes (LESC). */
  licenseWrites: Doc201LicenseWrite[]
  events: Doc201EventWrite[]
  stats: Pick<Doc201BatchStats, 'recordsCreated' | 'recordsUpdated' | 'licensesCreated' | 'licensesUpdated' | 'perType' | 'renewed' | 'newlyExpired' | 'wentBlank' | 'renewalConflicts' | 'datesMovedEarlier' | 'trackerDatesKept'>
  /** Old-system dates held back by the tracker sheet. */
  trackerDatesKept: Doc201TrackerDateKept[]
  /** Protected records that take the file's date because the person accepted it. */
  trackerDatesAccepted: number
  /** Pending submissions HR's file agrees with (>= proposed expiry) — the
   *  commit closes these as confirmed_by_import and clears their markers. */
  confirmedSubmissionIds: string[]
  /** The staging fence of each confirmed submission: its `updated_at` text as read at staging. The commit confirms a submission only while its
   *  `updated_at` still equals this (compared as a timestamp inside the database), so a submission HR reopened, edited or failed to approve
   *  after staging is never confirmed by a replay. Only ids whose fence was read appear here. */
  confirmedSubmissionFences: Record<string, string>
  /** Rows where an approved-renewal expiry would have been walked backwards
   *  by the file — no write, no event; surfaced in the import UI instead. */
  renewalConflicts: Doc201RenewalConflict[]
  /** Writes that move an expiry earlier than the one on record (excluding
   *  renewal conflicts). Warning only — the writes still happen. */
  datesMovedEarlier: Doc201EarlierDate[]
}

/** Collapse duplicate file rows that resolve to the same employee (a common
 *  data-entry artifact in real 201 exports) — keep the LAST occurrence (latest
 *  in the export wins). Without this, two rows for one guard each emit an
 *  op:'insert' for the same (employee_id, document_type_id), colliding on the
 *  unique constraint and aborting the whole commit. */
export function dedupeMatchedByEmployee(matched: Doc201MatchedRow[]): Doc201MatchedRow[] {
  const byEmployee = new Map<string, Doc201MatchedRow>()
  for (const m of matched) byEmployee.set(m.employeeId, m) // later overwrites earlier
  return [...byEmployee.values()]
}

export function diffDoc201(input: Doc201DiffInput): Doc201DiffResult {
  const { matched, currentByKey, typeIdByKey, reminderDaysByType, today, previousImportDate, pendingByKey, approvedExpiryByKey, lescTypeId, currentLicenseByEmployee, absentOptionalColumns } = input
  const absent = new Set<string>(absentOptionalColumns ?? [])
  const recordWrites: Doc201RecordWrite[] = []
  const licenseWrites: Doc201LicenseWrite[] = []
  const events: Doc201EventWrite[] = []
  const confirmedSubmissionIds: string[] = []
  const confirmedSubmissionFences: Record<string, string> = {}
  const confirm = (pending: { submissionId: string; updatedAt?: string }) => {
    confirmedSubmissionIds.push(pending.submissionId)
    if (pending.updatedAt !== undefined) confirmedSubmissionFences[pending.submissionId] = pending.updatedAt
  }
  const renewalConflicts: Doc201RenewalConflict[] = []
  const datesMovedEarlier: Doc201EarlierDate[] = []
  const trackerDatesKept: Doc201TrackerDateKept[] = []
  let trackerDatesAccepted = 0
  const accepted = new Set((input.acceptedHeld ?? []).map((a) => `${a.key}:${a.existing}:${a.incoming}`))
  let recordsCreated = 0, recordsUpdated = 0, renewed = 0, newlyExpired = 0, wentBlank = 0
  // Counted apart from recordsCreated/Updated: licences write to a COLUMN on
  // `employees`, not a row in employee_document_records. The lifecycle counters
  // below (renewed / newlyExpired / wentBlank) deliberately stay cross-channel
  // — those describe what happened to a document, not where it was stored.
  let licensesCreated = 0, licensesUpdated = 0
  // Per-doc-type breakdown. Deliberately record-channel only: LESC writes to a
  // column on `employees`, has no Doc201DocKey, and is already reported by the
  // licensesCreated/licensesUpdated pair.
  const perType = zeroPerTypeStats()

  const justCrossed = (oldExpiry: string, incoming: string): boolean =>
    // became past now, and was still valid at the previous import (so it flipped since then)
    incoming < today && previousImportDate !== null && oldExpiry >= previousImportDate

  // Tiers this expiry has already crossed as of the import date — what the sweep
  // would fire immediately, so we pre-stamp them to suppress the import flood.
  const stampFor = (key: Doc201DocKey, expiry: string): number[] =>
    crossedReminderTiers(expiry, today, reminderDaysByType[key] ?? [60, 30, 7], [])

  for (const { employeeId, row } of matched) {
    for (const key of DOC201_DOC_KEYS) {
      const documentTypeId = typeIdByKey[key]
      const mapKey = `${employeeId}:${documentTypeId}`
      const hasRecord = currentByKey.has(mapKey)
      const existing = currentByKey.get(mapKey) ?? null // null = record exists w/o expiry
      // `?? null`: a row stored in a preview staged before a key existed lacks it (undefined would pass the null skip below and write an
      // empty record or blank a held date). Such a key is an absent column, not a blank cell.
      const incoming = row.expiries[key] ?? null
      const keyAbsent = absent.has(key) || !(key in row.expiries)

      // Counted before any of the write/skip branches below, so it reflects
      // what the FILE says about this type rather than what we chose to write.
      if (incoming !== null && incoming < today) perType[key].expiredIncoming++

      if (incoming === null) {
        // Export hiccup → leave the record alone. A column the file never carried
        // is not a hiccup: nothing to count.
        if (hasRecord && !keyAbsent) wentBlank++
        continue
      }
      if (!hasRecord) {
        recordWrites.push({ employeeId, documentTypeId, expiry: incoming, op: 'insert', remindedThresholds: stampFor(key, incoming) })
        events.push({ employeeId, documentTypeId, kind: 'new_record', oldExpiry: null, newExpiry: incoming })
        recordsCreated++
        perType[key].created++
        continue
      }
      const pending = pendingByKey?.get(mapKey)

      // An old-system file never quietly undoes a date corrected from HR's tracker sheet, in either direction: nothing is
      // written or confirmed. Let through when the person accepted it, or when the guard's own pending renewal scan, itself
      // later than the kept date, corroborates a later date. An approved-renewal conflict stays the conflict below (accepting could not write it).
      const mark = input.source === 'tracker_sheet' ? undefined : input.trackerByKey?.get(mapKey)
      if (existing !== null && incoming !== existing && mark?.expiry === existing
        && !(incoming < existing && approvedExpiryByKey?.get(mapKey) === existing)
        && !(pending && pending.proposedExpiry > existing && incoming >= pending.proposedExpiry)) {
        if (accepted.has(`${mapKey}:${existing}:${incoming}`)) {
          trackerDatesAccepted++
        } else {
          trackerDatesKept.push({ employeeId, documentTypeId, existing, incoming, kind: incoming === mark.replacedExpiry ? 'old_date' : 'new_date' })
          if (justCrossed(existing, existing)) {
            events.push({ employeeId, documentTypeId, kind: 'newly_expired', oldExpiry: existing, newExpiry: existing })
            newlyExpired++
          }
          continue
        }
      }

      // Auto-confirm: a pending renewal submission HR's file now agrees with
      // (same-or-later expiry) closes as confirmed — regardless of whether
      // this cell's date is changing (a guard whose file already carried the
      // renewed date must still confirm, not linger pending forever).
      if (pending && incoming >= pending.proposedExpiry) {
        confirm(pending)
      }

      if (existing === null) {
        // Record exists but had no expiry (e.g. a manual stub). Fill in the
        // expiry, stamping already-crossed tiers. Not a lifecycle event.
        recordWrites.push({ employeeId, documentTypeId, expiry: incoming, op: 'update', remindedThresholds: stampFor(key, incoming), prevExpiry: null })
        recordsUpdated++
        perType[key].updated++
        continue
      }
      if (incoming === existing) {
        if (justCrossed(existing, incoming)) {
          events.push({ employeeId, documentTypeId, kind: 'newly_expired', oldExpiry: existing, newExpiry: incoming })
          newlyExpired++
        }
        continue // unchanged date → no record write
      }
      // No silent downgrade: the record's current expiry came from an
      // admin-approved renewal and the file shows an OLDER date. Skip the
      // write AND any event — surface it as a conflict for the owner to
      // reconcile with HR instead of silently undoing a verified scan.
      if (incoming < existing && approvedExpiryByKey?.get(mapKey) === existing) {
        renewalConflicts.push({ employeeId, documentTypeId, existing, incoming })
        continue
      }
      // date changed → stamp the new expiry's already-crossed tiers (a future
      // renewal yields [] and re-arms; a past date suppresses the sweep).
      recordWrites.push({ employeeId, documentTypeId, expiry: incoming, op: 'update', remindedThresholds: stampFor(key, incoming), prevExpiry: existing })
      if (incoming < existing) datesMovedEarlier.push({ employeeId, documentTypeId, existing, incoming })
      if (incoming > existing) {
        events.push({ employeeId, documentTypeId, kind: 'renewed', oldExpiry: existing, newExpiry: incoming })
        renewed++
      } else if (justCrossed(existing, incoming)) {
        events.push({ employeeId, documentTypeId, kind: 'newly_expired', oldExpiry: existing, newExpiry: incoming })
        newlyExpired++
      }
      recordsUpdated++
      perType[key].updated++
    }

    // ---- Security licence (LESC) ----------------------------------------
    // Same lifecycle as the record types above (auto-confirm a pending renewal, refuse
    // a silent downgrade of an approved one, emit renewed/newly_expired), but
    // the write lands on employees.license_expiry_date. Skipped entirely when
    // the file has no licence column (incoming null) or the caller didn't
    // supply the LESC wiring — so older exports import exactly as before.
    if (lescTypeId && currentLicenseByEmployee) {
      const incoming = row.licenseExpiry
      const mapKey = `${employeeId}:${lescTypeId}`
      const known = currentLicenseByEmployee.has(employeeId)
      const existing = currentLicenseByEmployee.get(employeeId) ?? null

      if (incoming === null) {
        // Blank cell / column absent — never null out a licence we already hold.
        if (known && existing !== null && !absent.has('lesc')) wentBlank++
      } else if (!known) {
        // Employee outside the loaded set: no safe before-value to diff against.
      } else {
        const pending = pendingByKey?.get(mapKey)
        if (pending && incoming >= pending.proposedExpiry) confirm(pending)

        if (existing === null) {
          // First licence on file. Emits new_record so the Renewed/Movement
          // surfaces can narrate the backfill, but counts on its OWN stat —
          // it is not a row in employee_document_records.
          licenseWrites.push({ employeeId, expiry: incoming, prevExpiry: null })
          events.push({ employeeId, documentTypeId: lescTypeId, kind: 'new_record', oldExpiry: null, newExpiry: incoming })
          licensesCreated++
        } else if (incoming === existing) {
          if (justCrossed(existing, incoming)) {
            events.push({ employeeId, documentTypeId: lescTypeId, kind: 'newly_expired', oldExpiry: existing, newExpiry: incoming })
            newlyExpired++
          }
        } else if (incoming < existing && approvedExpiryByKey?.get(mapKey) === existing) {
          renewalConflicts.push({ employeeId, documentTypeId: lescTypeId, existing, incoming })
        } else {
          licenseWrites.push({ employeeId, expiry: incoming, prevExpiry: existing })
          if (incoming < existing) datesMovedEarlier.push({ employeeId, documentTypeId: lescTypeId, existing, incoming })
          if (incoming > existing) {
            events.push({ employeeId, documentTypeId: lescTypeId, kind: 'renewed', oldExpiry: existing, newExpiry: incoming })
            renewed++
          } else if (justCrossed(existing, incoming)) {
            events.push({ employeeId, documentTypeId: lescTypeId, kind: 'newly_expired', oldExpiry: existing, newExpiry: incoming })
            newlyExpired++
          }
          licensesUpdated++
        }
      }
    }
  }
  return {
    recordWrites,
    licenseWrites,
    events,
    stats: { recordsCreated, recordsUpdated, licensesCreated, licensesUpdated, perType, renewed, newlyExpired, wentBlank, renewalConflicts: renewalConflicts.length, datesMovedEarlier: datesMovedEarlier.length, trackerDatesKept: trackerDatesKept.length },
    trackerDatesKept,
    trackerDatesAccepted,
    confirmedSubmissionIds,
    confirmedSubmissionFences,
    renewalConflicts,
    datesMovedEarlier,
  }
}
