'use server'

import { revalidatePath } from 'next/cache'
import { requireAdminSectionEdit } from '@/lib/admin-rbac/require'
import { withRateLimit } from '@/lib/rate-limit/wrap'
import { createAdminClient, createAdminClientAs } from '@/lib/supabase/admin'
import { selectInChunksStrict } from '@/lib/supabase/chunked-in'
import { logAuditEvent } from '@/lib/audit-log'
import { EMPLOYEE_INACTIVE_STATUSES } from '@/lib/employee-statuses'
import { parseDoc201Workbook } from '@/lib/doc201/parse'
import { bindPlanEvents, chunkCommitCalls, emptyCall } from '@/lib/doc201/commit-writes'
import { buildEmployeeIndexes, matchRow, type Doc201EmployeeLite, type Doc201MatchOutcome } from '@/lib/doc201/match'
import { buildSharedCodes } from '@/lib/doc201/shared-codes'
import { latestApprovedExpiry, type Doc201ApprovedSubmission } from '@/lib/doc201/renewal'
import { findCodeNameMismatches } from '@/lib/doc201/code-name-mismatch'
import { findStatusDisagreements } from '@/lib/doc201/status-disagreement'
import {
  diffDoc201,
  dedupeMatchedByEmployee,
  type Doc201MatchedRow,
  type Doc201RecordWrite,
  type Doc201LicenseWrite,
  type Doc201EventWrite,
  type Doc201RenewalConflict,
  type Doc201EarlierDate,
  type Doc201TrackerDateKept,
} from '@/lib/doc201/diff'
import {
  DOC201_DOC_KEYS,
  inspectDoc201FileDate,
  type Doc201DocKey,
  type Doc201BatchStats,
  type Doc201UnmatchedRow,
  type Doc201CodeNameMismatch,
  type Doc201StatusDisagreement,
  type Doc201SharedCodes,
  type Doc201ParsedRow,
  type Doc201OptionalColumnKey,
  type Doc201ImportSource,
  type Doc201TrackerDateKeptRow,
} from '@/lib/doc201/types'
import {
  DOC201_DOC_SHORT_LABELS,
  DOC201_GRID_FULL_LABELS,
  DOC201_IMPORT_STALE_DAYS,
  zeroPerTypeStats,
  type Doc201GridKey,
  type Doc201PerTypeStats,
} from '@/lib/doc201/expiry'
import { freshnessFor } from '@/lib/doc201/freshness'
import { getDoc201Freshness } from '@/lib/doc201/read'
import { droppedColumnsAlert } from '@/lib/doc201/freshness-labels'
import { notifyAdmins } from '@/lib/notifications/admin-notify'
import {
  boundFilenameDate,
  checkFileDate,
  conflictWorsened,
  type CommittedBatchSummary,
  type FileDateConflict,
} from '@/lib/doc201/file-date-check'
import {
  inferAsOfDate,
  asOfStaleness,
  type Doc201InferredAsOf,
  type Doc201AsOfStaleness,
} from '@/lib/doc201/infer-file-date'
import { fileDateLabel } from '@/lib/doc201/pdf/format'
import { todayPHT } from '@/lib/datetime/pht'
import { formatPhtDateTime } from '@/lib/datetime/pht-datetime'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { fetchKeysetRows } from '@/lib/dashboard/fetch-keyset-rows'
import { isUuid } from '@/lib/uuid'
import {
  unfinishedImportBlock,
  classifyUnfinished,
  readCommittedAfter,
  DOC201_COMMIT_LEASE_MINUTES,
  UNFINISHED_CHECK_FAILED,
} from './unfinished'

const EXPIRING_FILES_PATH = '/dashboard/admin/deployment/expiring-files'
/** Most kept (and so tickable) rows sent to the page; the true total travels in the stats. */
const TRACKER_ROW_CAP = 2000
const TRACKER_CHECK_FAILED = 'Could not check the dates from HR\u2019s tracker sheet. Nothing has been saved \u2014 please try again.'
const RENEWAL_CHECK_FAILED = 'Could not check the approved renewals. Nothing has been saved \u2014 please try again.'
const IMPORT_READ_FAILED = 'Could not read the guards and papers on file. Nothing has been saved \u2014 please try again.'
/** A Finish: part of the plan may already be written. */
const IMPORT_RETRY_READ_FAILED = 'Could not read the guards and papers on file. Nothing more has been saved \u2014 please try again.'
const SOURCE_REQUIRED = 'Choose where this file is from: HR\'s old system or HR\'s tracker sheet. Nothing has been saved.'
/** An upload must say where its file is from; a stored batch reads anything else as the old system (sourceOf). */
const isSource = (v: unknown): v is Doc201ImportSource => v === 'old_system' || v === 'tracker_sheet'
const sourceOf = (v: unknown): Doc201ImportSource => (v === 'tracker_sheet' ? 'tracker_sheet' : 'old_system')

/** A renewal conflict resolved to display-ready fields (spec §5 — the owner
 *  needs to see WHICH guard/document to reconcile with HR, not just a count). */
export interface Doc201RenewalConflictRow {
  guardName: string
  guardCode: string | null
  docLabel: string
  /** The record's current expiry (came from an approved renewal) — kept. */
  existing: string
  /** HR file's older expiry — ignored. */
  incoming: string
}

/** An expiry the file moves earlier than the one on record, resolved to
 *  display-ready fields. Warning only: the file's date IS saved. */
export interface Doc201EarlierDateRow {
  guardName: string
  guardCode: string | null
  docLabel: string
  /** The expiry on record before this import. */
  existing: string
  /** The earlier expiry in HR's file (the value that is saved). */
  incoming: string
}

export interface Doc201PreviewResult {
  importId: string
  stats: Doc201BatchStats
  fileDate: string | null
  sourceFilename: string
  renewalConflicts: Doc201RenewalConflictRow[]
  /** Expiries this file moves earlier than the one on record (first 200; the
   *  true total is `stats.datesMovedEarlier`). */
  datesMovedEarlier: Doc201EarlierDateRow[]
  source: Doc201ImportSource
  /** Dates this old-system file disagrees with that are kept from HR's tracker sheet (first 2000; the true total is
   *  `stats.trackerDatesKept`). Each can be accepted on Confirm. */
  trackerDatesKept: Doc201TrackerDateKeptRow[]
  /** Optional columns this file did not carry (APE / Chest PA / LESC). The
   *  preview names them so a header renamed at source shows up as a visible
   *  choice rather than a silent column of nulls. */
  absentOptionalColumns: Doc201OptionalColumnKey[]
  /** Expiry-date columns this file carries that the import does not read; the
   *  preview names them so a new HR column is noticed, not silently skipped. */
  ignoredDateColumns: string[]
  /** Set when this file's as-of date is already committed, or falls behind the
   *  newest committed one — both silent until now, and both only cheap to fix
   *  before Confirm. Null on the ordinary path. */
  fileDateConflict: FileDateConflict | null
  /** The date in the filename when it was refused for being after today (PHT),
   *  so the preview can say why the batch has no as-of date. Null otherwise. */
  ignoredFutureFileDate?: string | null
  /** The date in the filename ('2026-09-31') when it looks like a date but is
   *  not a real calendar day, so the preview can say so instead of "no date".
   *  Null otherwise. */
  invalidFileDate?: string | null
  /** Earliest day the file's own contents prove it could have been exported.
   *  Null when nothing in it can bound the date. */
  inferredAsOf: Doc201InferredAsOf | null
  /** Set when the filename's date is provably earlier than that bound — the
   *  stale-token case that `fileDateConflict` cannot see. Null on the
   *  ordinary path. */
  asOfStaleness: Doc201AsOfStaleness | null
}

type Admin = ReturnType<typeof createAdminClient>

type DiffStats = Pick<
  Doc201BatchStats,
  | 'recordsCreated' | 'recordsUpdated' | 'licensesCreated' | 'licensesUpdated'
  | 'renewed' | 'newlyExpired' | 'wentBlank' | 'renewalConflicts' | 'perType' | 'datesMovedEarlier' | 'trackerDatesKept'
>

interface CommitPlan {
  recordWrites: Doc201RecordWrite[]
  /** Security-licence writes → employees.license_expiry_date. Optional so a
   *  commit_plan persisted by an older deploy still replays (it simply has no
   *  licence writes to apply). */
  licenseWrites?: Doc201LicenseWrite[]
  events: Doc201EventWrite[]
  /** document_types.id of the security licence, recorded when the plan is
   *  staged so events bind to their writes the same way on every replay, with no
   *  lookup at commit time. Absent on a plan staged by an earlier deploy (see
   *  bindPlanEvents). */
  lescTypeId?: string | null
  /** Licence counters and the per-type breakdown are optional for the same
   *  reason as licenseWrites above: a plan staged by an earlier deploy folded
   *  licences into recordsCreated and carries no per-type map at all. */
  diffStats: Omit<DiffStats, 'licensesCreated' | 'licensesUpdated' | 'perType' | 'datesMovedEarlier' | 'trackerDatesKept'>
    & Partial<Pick<DiffStats, 'licensesCreated' | 'licensesUpdated' | 'perType' | 'datesMovedEarlier' | 'trackerDatesKept'>>
  confirmedSubmissionIds: string[]
  /** The staging fence of each confirmed submission (its `updated_at` text as read at staging). Absent on a plan staged by an older deploy: it is
   *  then confirmed unfenced, as before. The commit sends each chunk's fences with its ids, a restarted Finish included. */
  confirmedSubmissionFences?: Record<string, string>
  renewalConflicts: Doc201RenewalConflict[]
  /** Optional: a plan staged by an older deploy has no earlier-date list (it
   *  replays without one, and its stats count falls back to 0). */
  datesMovedEarlier?: Doc201EarlierDate[]
  /** Old-system dates held back by the tracker sheet, how many accepted rows were let through, and the ticks the plan was
   *  computed with. All optional: a plan staged by an older deploy held nothing. */
  trackerDatesKept?: Doc201TrackerDateKept[]
  trackerDatesAccepted?: number
  acceptedHeld?: AcceptedHeld[]
  /** The shared-code warning as it stood when the plan was staged. A retry writes
   *  from THIS plan, so its stats must describe the same resolution — today's
   *  employee statuses, names and codes can differ by then. Absent on a plan
   *  staged before this existed (the stats then fall back to a recompute). */
  sharedCodes?: Doc201SharedCodes
  /** The match results as they stood when the plan was staged, for the same
   *  reason as sharedCodes: the stats of a retry must describe the file the plan
   *  was built from, not today's employees. Absent on a plan staged before this
   *  existed (the stats then fall back to a recompute). */
  matchStats?: StagedMatchStats
}

type StagedMatchStats = Pick<Doc201BatchStats, 'matchedByCode' | 'matchedByName' | 'skippedTerminal' | 'unmatchedRows'> & {
  codeNameMismatches: Doc201CodeNameMismatch[]
  /** Optional: a plan staged before this existed lacks it (the stats then fall
   *  back to today's recompute, like sharedCodes). */
  statusDisagreements?: Doc201StatusDisagreement[]
}

type RenewalMaps = {
  pendingByKey: Map<string, { submissionId: string; proposedExpiry: string; updatedAt?: string }>
  approvedExpiryByKey: Map<string, string>
}

// Renewal reconciliation inputs: pending submissions (to auto-confirm) and
// approved-renewal expiries (to refuse silent downgrades). Shared by the
// preview and commit diff calls so the preview shows conflicts before commit.
// Null when the read failed: the caller must stop, or that refusal is silently off.
async function loadRenewalMaps(admin: Admin): Promise<RenewalMaps | null> {
  type Sub = Doc201ApprovedSubmission & { status: string; updated_at: string | null; claim_id: string | null } & Record<string, unknown>
  let subs: Sub[]
  try {
    // Keyset by id, not offset: a row leaving this status-filtered set between pages would make an offset page skip another.
    subs = (await fetchKeysetRows<Sub>(() => (admin as any)
      .from('doc201_renewal_submissions')
      .select('id, employee_id, document_type_id, status, proposed_expiry, approved_expiry, decided_at, updated_at, claim_id')
      .in('status', ['pending', 'approved']), { sort: null, maxRows: Infinity })).rows
  } catch (e) {
    console.error('[doc201 import] renewals read failed', e instanceof Error ? e : undefined)
    return null
  }
  // The partial unique index allows one pending row per (employee_id, document_type_id), so their order never matters.
  const pendingByKey: RenewalMaps['pendingByKey'] = new Map()
  for (const s of subs) {
    if (s.status !== 'pending') continue
    // updated_at is kept as the text PostgREST returned: the database compares it as a timestamp (the staging fence), never as text
    pendingByKey.set(`${s.employee_id}:${s.document_type_id}`, { submissionId: s.id, proposedExpiry: s.proposed_expiry, ...(typeof s.updated_at === 'string' ? { updatedAt: s.updated_at } : {}) })
  }
  // The date HR approved (corrected, else as proposed) of the LATEST applied approval: an older one would never match the record,
  // and one still being applied (claim_id set) is not on the record yet.
  return { pendingByKey, approvedExpiryByKey: latestApprovedExpiry(subs.filter((s) => s.status === 'approved' && !s.claim_id)) }
}

// Resolve raw (employeeId, documentTypeId) rows (renewal conflicts, earlier
// dates) to display-ready guard name/code + document label, using the employee
// list + label map the caller already has in scope (both are already fully
// loaded for the match phase, so no extra query is needed). These lists are
// expected to be short; capped at 200 so a pathological batch can't blow up
// the response payload (the true total travels in the stats).
const RESOLVED_ROW_CAP = 200
function resolveDocRows(
  items: Doc201RenewalConflict[],
  employeesById: Map<string, Doc201EmployeeLite>,
  docLabelByTypeId: Map<string, string>,
): Doc201RenewalConflictRow[] {
  return items.slice(0, RESOLVED_ROW_CAP).map((c) => {
    const emp = employeesById.get(c.employeeId)
    return {
      guardName: emp?.fullName ?? 'Unknown guard',
      guardCode: emp?.guardCode ?? null,
      docLabel: docLabelByTypeId.get(c.documentTypeId) ?? 'Unknown document',
      existing: c.existing,
      incoming: c.incoming,
    }
  })
}

/** document_types.id → label. The eight record types use their short grid
 *  label; the security licence (not an employee_document_records type) gets its
 *  full name so its rows never read "Unknown document". */
function buildDocLabelByTypeId(
  typeIdByKey: Record<Doc201DocKey, string>,
  lescTypeId: string | null | undefined,
): Map<string, string> {
  const labels = new Map<string, string>(
    Object.entries(typeIdByKey).map(([key, id]) => [id, DOC201_DOC_SHORT_LABELS[key as Doc201DocKey]]),
  )
  if (lescTypeId) labels.set(lescTypeId, DOC201_GRID_FULL_LABELS.lesc)
  return labels
}

// The dates HR's tracker sheet corrected, for an old-system file only (a tracker file is never held). Null when the read
// failed: the caller must stop, never import unprotected.
async function loadTrackerDates(admin: Admin, source: Doc201ImportSource): Promise<Map<string, { expiry: string; replacedExpiry: string | null }> | null> {
  if (source === 'tracker_sheet') return new Map()
  try {
    const rows = await fetchAllRows<{ employee_id: string; document_type_id: string; expiry: string; replaced_expiry: string | null }>(
      () => (admin as any).from('doc201_tracker_dates').select('employee_id, document_type_id, expiry, replaced_expiry'),
      1000,
      { tiebreak: ['employee_id', 'document_type_id'] },
    )
    return new Map(rows.map((r) => [`${r.employee_id}:${r.document_type_id}`, { expiry: r.expiry, replacedExpiry: r.replaced_expiry }]))
  } catch (e) {
    console.error('[doc201 import] tracker dates read failed', e instanceof Error ? e : undefined)
    return null
  }
}

function resolveTrackerRows(
  items: Doc201TrackerDateKept[],
  employeesById: Map<string, Doc201EmployeeLite>,
  docLabelByTypeId: Map<string, string>,
): Doc201TrackerDateKeptRow[] {
  return items.slice(0, TRACKER_ROW_CAP).map((c) => {
    const emp = employeesById.get(c.employeeId)
    return {
      ...c,
      guardName: emp?.fullName ?? 'Unknown guard',
      guardCode: emp?.guardCode ?? null,
      docLabel: docLabelByTypeId.get(c.documentTypeId) ?? 'Unknown document',
    }
  })
}

type AcceptedHeld = { employeeId: string; documentTypeId: string; existing: string; incoming: string }

/** The ticks as the client sent them, validated (a server action is its own endpoint). Null = not usable. */
function parseAcceptHeld(input: unknown): AcceptedHeld[] | null {
  if (input === undefined) return []
  if (!Array.isArray(input) || input.length > TRACKER_ROW_CAP) return null
  const out: AcceptedHeld[] = []
  for (const a of input as Array<Partial<AcceptedHeld> | null>) {
    if (!a || !isUuid(a.employeeId) || !isUuid(a.documentTypeId) || typeof a.existing !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(a.existing)
      || typeof a.incoming !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(a.incoming)) return null
    out.push({ employeeId: a.employeeId, documentTypeId: a.documentTypeId, existing: a.existing, incoming: a.incoming })
  }
  return out
}

const acceptedKeys = (list: AcceptedHeld[]) => list.map((a) => `${a.employeeId}:${a.documentTypeId}:${a.existing}:${a.incoming}`).sort().join('|')

// Result of the deterministic match phase (stable across commit retries).
interface MatchPhase {
  matched: Doc201MatchedRow[]
  matchedByCode: number
  matchedByName: number
  skippedTerminal: number
  unmatchedRows: Doc201UnmatchedRow[]
  /** Guard codes several different people share in the file (warning only). */
  sharedCodes: Doc201SharedCodes
  /** Code matches whose file name is a different person (warning only). */
  codeNameMismatches: Doc201CodeNameMismatch[]
  /** Guards HR's file marks as left that the app still has active (informational). */
  statusDisagreements: Doc201StatusDisagreement[]
}

function withoutUnreadTraining(perType: Doc201PerTypeStats, rows: Doc201ParsedRow[]): Doc201PerTypeStats {
  // Zero rows too: an empty file can carry no certificate date.
  if (rows.some((r) => 'training_sbr' in r.expiries)) return perType
  const { training_sbr: _unread, ...rest } = perType
  return rest as Doc201PerTypeStats // the done screen fills the missing key itself, as for a seven-key plan
}

function stagedMatchStats(mp: MatchPhase): StagedMatchStats {
  return {
    matchedByCode: mp.matchedByCode, matchedByName: mp.matchedByName, skippedTerminal: mp.skippedTerminal,
    unmatchedRows: mp.unmatchedRows, codeNameMismatches: mp.codeNameMismatches,
    statusDisagreements: mp.statusDisagreements,
  }
}

function runMatchPhase(
  rows: Doc201ParsedRow[],
  idx: ReturnType<typeof buildEmployeeIndexes>,
  employeesById: ReadonlyMap<string, Doc201EmployeeLite>,
): MatchPhase {
  const matched: Doc201MatchedRow[] = []
  const unmatchedRows: Doc201UnmatchedRow[] = []
  const outcomes: Doc201MatchOutcome[] = []
  let matchedByCode = 0, matchedByName = 0, skippedTerminal = 0
  for (const row of rows) {
    const m = matchRow(row, idx)
    outcomes.push(m)
    if (m.kind === 'matched') {
      matched.push({ employeeId: m.employeeId, row })
      if (m.via === 'code') matchedByCode++; else matchedByName++
    } else if (m.kind === 'skipped_terminal') {
      skippedTerminal++
    } else {
      unmatchedRows.push({ rowIndex: row.rowIndex, guardCode: row.guardCode, name: row.name, detachmentName: row.detachmentName, reason: m.reason })
    }
  }
  // Collapse duplicate file rows that resolve to one guard before diffing.
  const kept = dedupeMatchedByEmployee(matched)
  const keptRowByEmployee = new Map(kept.map((m) => [m.employeeId, m.row]))
  const sharedCodes = buildSharedCodes(rows, outcomes, idx, employeesById, keptRowByEmployee)
  return {
    matched: kept, matchedByCode, matchedByName, skippedTerminal, unmatchedRows, sharedCodes,
    codeNameMismatches: findCodeNameMismatches(rows, outcomes, employeesById, keptRowByEmployee, sharedCodes),
    statusDisagreements: findStatusDisagreements(rows, outcomes, employeesById),
  }
}

const sameExpiries = (a: Map<string, string>, b: Map<string, string>) =>
  a.size === b.size && [...a].every(([key, expiry]) => b.get(key) === expiry)

/**
 * The licences, current records and renewals one preview compares, read as they stood together. An approval writes its date and
 * becomes an applied approval in one transaction, so equal approved dates before and after the other reads mean none landed in
 * between. Otherwise a date on record would not match its approval, and an older file date would be listed as an update instead of
 * a renewal conflict. Bounded: after three tries the last read stands, since the commit reads everything again. Null when the
 * renewals could not be read.
 */
async function readPreviewState(admin: Admin, rows: Doc201ParsedRow[], typeIds: string[]) {
  let before = await loadRenewalMaps(admin)
  for (let attempt = 1; before; attempt++) {
    const { employees, licenseByEmployee } = await loadEmployeesLite(admin)
    const employeesById = new Map(employees.map((e) => [e.id, e]))
    const mp = runMatchPhase(rows, buildEmployeeIndexes(employees), employeesById)
    const currentByKey = await loadCurrentRecords(admin, mp.matched.map((m) => m.employeeId), typeIds)
    const renewals = await loadRenewalMaps(admin)
    if (!renewals) return null
    if (attempt === 3 || sameExpiries(before.approvedExpiryByKey, renewals.approvedExpiryByKey)) {
      return { licenseByEmployee, employeesById, mp, currentByKey, renewals }
    }
    before = renewals
  }
  return null
}

/**
 * Match + diff a set of parsed rows against live DB state and shape the preview
 * numbers. Shared by the upload path and by `setDoc201PreviewAsOfDate`, which
 * re-runs exactly this against the SAME rows under a corrected as-of date —
 * every figure the preview shows (`newlyExpired`, the per-type "already
 * expired" column, the reminder tiers `diffDoc201` pre-stamps) is measured as
 * of that date, so changing it and reusing the old numbers would display a
 * preview that does not describe the import about to run.
 */
async function buildPreviewStats(
  admin: Admin,
  input: {
    rows: Doc201ParsedRow[]
    totalRows: number
    absentOptionalColumns: Doc201OptionalColumnKey[]
    ignoredDateColumns: string[]
    fileDate: string | null
    /** Exclude this preview row from the history checks (it is already staged). */
    excludeBatchId?: string
    source: Doc201ImportSource
    trackerByKey: Map<string, { expiry: string; replacedExpiry: string | null }>
  },
): Promise<{ error: string } | {
  stats: Doc201BatchStats
  renewalConflictRows: Doc201RenewalConflictRow[]
  datesMovedEarlierRows: Doc201EarlierDateRow[]
  trackerDatesKeptRows: Doc201TrackerDateKeptRow[]
  fileDateConflict: FileDateConflict | null
}> {
  const read = await readsOrNull(async () => {
    const types = await resolveTypes(admin)
    const lescTypeId = await resolveLescTypeId(admin)
    return {
      ...types,
      lescTypeId,
      state: await readPreviewState(admin, input.rows, Object.values(types.typeIdByKey)),
      committedBatches: await loadCommittedBatchSummaries(admin),
      previousImportDate: await loadPreviousImportDate(admin, input.excludeBatchId),
    }
  })
  if (!read) return { error: IMPORT_READ_FAILED }
  if (!read.state) return { error: RENEWAL_CHECK_FAILED }
  const { typeIdByKey, reminderDaysByType, lescTypeId, committedBatches, previousImportDate } = read
  const { licenseByEmployee, employeesById, mp, currentByKey, renewals: { pendingByKey, approvedExpiryByKey } } = read.state
  const fileDateConflict = checkFileDate(input.fileDate, committedBatches)
  const diff = diffDoc201({ matched: mp.matched, currentByKey, typeIdByKey, reminderDaysByType, today: input.fileDate ?? todayPHT(), previousImportDate, pendingByKey, approvedExpiryByKey, lescTypeId: lescTypeId ?? undefined, currentLicenseByEmployee: licenseByEmployee, absentOptionalColumns: input.absentOptionalColumns, source: input.source, trackerByKey: input.trackerByKey })

  const docLabelByTypeId = buildDocLabelByTypeId(typeIdByKey, lescTypeId)

  return {
    renewalConflictRows: resolveDocRows(diff.renewalConflicts, employeesById, docLabelByTypeId),
    datesMovedEarlierRows: resolveDocRows(diff.datesMovedEarlier, employeesById, docLabelByTypeId),
    trackerDatesKeptRows: resolveTrackerRows(diff.trackerDatesKept, employeesById, docLabelByTypeId),
    fileDateConflict,
    stats: {
      rowsRead: input.totalRows,
      matchedByCode: mp.matchedByCode, matchedByName: mp.matchedByName,
      unmatched: mp.unmatchedRows.length, unmatchedRows: mp.unmatchedRows,
      sharedCodes: mp.sharedCodes,
      codeNameMismatches: mp.codeNameMismatches,
      statusDisagreements: mp.statusDisagreements,
      skippedTerminal: mp.skippedTerminal,
      recordsCreated: diff.stats.recordsCreated,
      recordsUpdated: diff.stats.recordsUpdated,
      licensesCreated: diff.stats.licensesCreated,
      licensesUpdated: diff.stats.licensesUpdated,
      perType: diff.stats.perType,
      absentOptionalColumns: input.absentOptionalColumns,
      ignoredDateColumns: input.ignoredDateColumns,
      renewed: diff.stats.renewed,
      newlyExpired: diff.stats.newlyExpired,
      wentBlank: diff.stats.wentBlank,
      totalExpiredActiveScope: 0, // computed at commit
      renewalConflicts: diff.stats.renewalConflicts,
      datesMovedEarlier: diff.stats.datesMovedEarlier,
      trackerDatesKept: diff.stats.trackerDatesKept,
    },
  }
}

// ---- parseDoc201Import: upload → parse → match → diff (preview) → stage row ----
// Rate-limited (default_server_action bucket) like the McDo importer; the
// section gate below is the real authorization check.
export const parseDoc201Import = withRateLimit(null, async (
  _user,
  fd: FormData,
): Promise<{ ok: true; preview: Doc201PreviewResult } | { error: string; unfinishedBlock?: true }> => {
  const gate = await requireAdminSectionEdit('deployment', 'import 201 files')
  if (!gate.ok) return { error: gate.error }

  const file = fd.get('file') as File | null
  if (!file) return { error: 'No file uploaded.' }
  const source = fd.get('source')
  if (!isSource(source)) return { error: SOURCE_REQUIRED }
  const admin = createAdminClient()

  // A fresh diff against a half-written register would mis-count, so an import
  // that stopped halfway has to be finished first. Before parsing: nothing is
  // staged or written when this refuses.
  const blocked = await unfinishedImportBlock(admin)
  if (blocked) return blockedResult(blocked)

  let parsed
  try {
    parsed = parseDoc201Workbook(Buffer.from(await file.arrayBuffer()))
  } catch (e) {
    return { error: e instanceof Error ? e.message : 'Could not read the file.' }
  }

  // Same bound as the manual as-of edit: a filename date after today (a swapped
  // day/month) is not stored. It falls to the no-date path, so the admin re-dates it.
  const { date: nameDate, invalidDigits: invalidFileDate } = inspectDoc201FileDate(file.name)
  const { fileDate, ignoredFutureDate } = boundFilenameDate(nameDate, todayPHT())
  // The file dates itself from its own contents — independent of the filename,
  // which has now been wrong 3 times in 7 imports. Bounded by the upload day so
  // a far-future typo cannot date the export to the next century.
  const inferredAsOf = inferAsOfDate(parsed.rows, todayPHT())
  const staleness = asOfStaleness(fileDate, inferredAsOf)

  const trackerByKey = await loadTrackerDates(admin, source)
  if (!trackerByKey) return { error: TRACKER_CHECK_FAILED }

  const built = await buildPreviewStats(admin, {
    source,
    trackerByKey,
    rows: parsed.rows,
    totalRows: parsed.totalRows,
    absentOptionalColumns: parsed.absentOptionalColumns,
    ignoredDateColumns: parsed.ignoredDateColumns,
    fileDate,
  })
  if ('error' in built) return built
  const { stats, renewalConflictRows, datesMovedEarlierRows, trackerDatesKeptRows, fileDateConflict } = built

  // Stage the preview batch row (holds parsed rows for re-diff on commit).
  // The conflict verdict rides along so the commit can tell "the admin saw this
  // and chose to proceed" apart from "this appeared while the tab sat open".
  const payload = { rows: parsed.rows as Doc201ParsedRow[], fileDate, absentOptionalColumns: parsed.absentOptionalColumns, ignoredDateColumns: parsed.ignoredDateColumns, fileDateConflict, inferredAsOf }
  const { data, error } = await (admin as any)
    .from('doc201_import_batches')
    .insert({ status: 'preview', source, source_filename: file.name, file_date: fileDate, parsed_payload: payload, stats })
    .select('id')
    .single()
  if (error || !data) return { error: 'Failed to stage the import.' }

  await logAuditEvent({ action: 'doc201_import.preview', resourceType: 'doc201_import', resourceId: data.id, metadata: { rowsRead: stats.rowsRead, source, fileDateConflict: fileDateConflict?.kind ?? null, asOfStaleByDays: staleness?.staleByDays ?? null, ignoredFutureFileDate: ignoredFutureDate, invalidFileDate } }).catch(() => {})
  // Housekeeping, never fatal — this upload is already staged and valid.
  await pruneAbandonedPreviews(admin, data.id).catch((e) => {
    console.error('[doc201 import] preview prune threw:', e)
  })
  return { ok: true, preview: { importId: data.id, stats, fileDate, sourceFilename: file.name, renewalConflicts: renewalConflictRows, datesMovedEarlier: datesMovedEarlierRows, source, trackerDatesKept: trackerDatesKeptRows, absentOptionalColumns: parsed.absentOptionalColumns, ignoredDateColumns: parsed.ignoredDateColumns, fileDateConflict, ignoredFutureFileDate: ignoredFutureDate, invalidFileDate, inferredAsOf, asOfStaleness: staleness } }
})

// ---- setDoc201PreviewAsOfDate: correct a staged preview's as-of date ----
// Until now the ONLY way to fix a wrong as-of date was to cancel, rename the
// .xls on disk and upload again — which is why a stale filename has survived
// into three committed batches. The rows are already staged, so re-dating is
// just a re-diff against the same payload.
//
// Rate-limited and section-gated exactly like its siblings: a server action is
// its own POST endpoint, and this one rewrites what a pending import will be
// measured against.
export const setDoc201PreviewAsOfDate = withRateLimit(null, async (
  _user,
  input: { importId: string; fileDate: string },
): Promise<{ ok: true; preview: Doc201PreviewResult } | { error: string }> => {
  const gate = await requireAdminSectionEdit('deployment', 'set the 201 import as-of date')
  if (!gate.ok) return { error: gate.error }
  const admin = createAdminClient()

  if (!/^\d{4}-\d{2}-\d{2}$/.test(input.fileDate)) return { error: 'Pick a valid date.' }
  // An as-of date in the future would put the batch ahead of every real import
  // on the trend and measure the backlog against a day that has not happened.
  if (input.fileDate > todayPHT()) return { error: 'The as-of date cannot be in the future.' }

  const { data: batch } = await (admin as any)
    .from('doc201_import_batches')
    .select('id, status, source, source_filename, parsed_payload, stats, commit_plan')
    .eq('id', input.importId)
    .maybeSingle()
  if (!batch) return { error: 'Import not found.' }
  if (batch.status !== 'preview') return { error: 'This import was already committed.' }
  // A staged plan means the write phase may already have run against the old
  // date; re-dating then would describe an import that is no longer pending.
  if (batch.commit_plan) return { error: 'This import has already started committing — re-upload the file to re-date it.' }

  const payload = batch.parsed_payload as {
    rows: Doc201ParsedRow[]
    absentOptionalColumns?: Doc201OptionalColumnKey[]
    ignoredDateColumns?: string[]
    inferredAsOf?: Doc201InferredAsOf | null
  }
  const absentOptionalColumns = payload.absentOptionalColumns ?? []
  const ignoredDateColumns = payload.ignoredDateColumns ?? []
  const inferredAsOf = payload.inferredAsOf ?? null
  const source = sourceOf(batch.source)
  const trackerByKey = await loadTrackerDates(admin, source)
  if (!trackerByKey) return { error: TRACKER_CHECK_FAILED }

  const built = await buildPreviewStats(admin, {
    source,
    trackerByKey,
    rows: payload.rows,
    // `rowsRead` counts every data row the workbook had, which is not
    // necessarily `rows.length`. Carrying the staged figure forward keeps a
    // re-dated preview reporting the same total as the upload that made it.
    totalRows: (batch.stats as Doc201BatchStats | null)?.rowsRead ?? payload.rows.length,
    absentOptionalColumns,
    ignoredDateColumns,
    fileDate: input.fileDate,
    excludeBatchId: input.importId,
  })
  if ('error' in built) return built
  const { stats, renewalConflictRows, datesMovedEarlierRows, trackerDatesKeptRows, fileDateConflict } = built

  const nextPayload = { ...payload, fileDate: input.fileDate, absentOptionalColumns, ignoredDateColumns, fileDateConflict, inferredAsOf }
  const { error } = await (admin as any)
    .from('doc201_import_batches')
    .update({ file_date: input.fileDate, parsed_payload: nextPayload, stats })
    .eq('id', input.importId)
    .eq('status', 'preview')
  if (error) return { error: 'Failed to update the as-of date; please retry.' }

  await logAuditEvent({ action: 'doc201_import.set_as_of_date', resourceType: 'doc201_import', resourceId: input.importId, metadata: { fileDate: input.fileDate, inferredAsOf: inferredAsOf?.earliestAsOf ?? null } }).catch(() => {})

  return {
    ok: true,
    preview: {
      importId: input.importId,
      stats,
      fileDate: input.fileDate,
      sourceFilename: batch.source_filename ?? '',
      renewalConflicts: renewalConflictRows,
      datesMovedEarlier: datesMovedEarlierRows,
      source,
      trackerDatesKept: trackerDatesKeptRows,
      absentOptionalColumns,
      ignoredDateColumns,
      fileDateConflict,
      inferredAsOf,
      asOfStaleness: asOfStaleness(input.fileDate, inferredAsOf),
    },
  }
})

// ---- commitDoc201Import: replay-safe commit against a stored plan ----
// The diff is computed against FRESH DB state on the FIRST attempt and stored in
// commit_plan (fenced on our claim); a retry replays that same plan rather than
// re-diffing against a half-written DB (which would silently drop new_record
// events). The writes go through the `doc201_apply_import_writes` function, in
// chunks of at most 1,000: each call is one transaction that re-checks our claim,
// writes a record/licence only if it still holds the value the plan saw, and
// inserts that write's history event in the same transaction. Events are never
// deleted, so a record written by a crashed attempt keeps its event even if an
// admin edits it before Finish; a retry or an accidental double-commit converges
// to the correct state.
export const commitDoc201Import = withRateLimit(null, async (
  _user,
  input: { importId: string; acceptHeld?: AcceptedHeld[] },
): Promise<CommitResult> => {
  const gate = await requireAdminSectionEdit('deployment', 'commit 201 file imports')
  if (!gate.ok) return { error: gate.error }
  // Used only when the plan is staged; Finish sends none and replays the plan.
  const acceptHeld = parseAcceptHeld(input.acceptHeld)
  if (!acceptHeld) return { error: 'Could not read the ticked dates. Nothing has been saved \u2014 upload the file again.' }
  const admin = createAdminClient()
  const userId = gate.access.userId

  const { data: batch } = await (admin as any)
    .from('doc201_import_batches')
    .select('id, status')
    .eq('id', input.importId)
    .maybeSingle()
  if (!batch) return { error: 'Import not found.' }
  if (batch.status !== 'preview') return { error: 'This import was already committed.' }

  // Claim the batch before anything else: ONE guarded UPDATE, so of two commits
  // started together (a second tab, a second admin, a double click) exactly one
  // proceeds. Without it the second replays the same plan alongside the first
  // and the delete-then-insert of events can double them. A claim older than
  // the lease is an attempt that died, so it can be taken over.
  //
  // The UPDATE RETURNS the row the commit works from, atomically with the stamp:
  // a plan staged by another attempt between the read above and this claim is
  // then replayed, never overwritten by a fresh diff against a half-written
  // register.
  const claimedAt = new Date().toISOString()
  const staleBefore = new Date(Date.now() - DOC201_COMMIT_LEASE_MINUTES * 60_000).toISOString()
  const { data: claim, error: claimError } = await (admin as any)
    .from('doc201_import_batches')
    .update({ commit_started_at: claimedAt })
    .eq('id', input.importId)
    .eq('status', 'preview')
    .or(`commit_started_at.is.null,commit_started_at.lt.${staleBefore}`)
    .select('id, status, source, file_date, created_at, source_filename, parsed_payload, commit_plan, stats')
    .maybeSingle()
  if (claimError) {
    console.error('[doc201 import] commit claim failed', { error: claimError })
    return { error: 'Could not start the save. Nothing has been saved — please try again.' }
  }
  if (!claim) {
    // Zero rows is not an error: someone else holds a live claim, or it flipped.
    const { data: now } = await (admin as any)
      .from('doc201_import_batches')
      .select('status, commit_started_at')
      .eq('id', input.importId)
      .maybeSingle()
    if (!now) return { error: 'Import not found.' }
    if (now.status !== 'preview') return { error: 'This import was already committed.' }
    if (typeof now.commit_started_at !== 'string') {
      return { error: 'Could not start the save. Nothing has been saved — please try again.' }
    }
    return {
      error: `This import is still saving (started ${formatPhtDateTime(now.commit_started_at, 'medium')}). Wait a few minutes, then reload the page.`,
      unfinishedBlock: true,
    }
  }

  // Every error return below releases the claim so the Finish button works at
  // once instead of after the lease; a success keeps the stamp as history.
  let result: CommitResult
  try {
    result = await commitClaimedBatch(admin, userId, input.importId, claim, claimedAt, input.acceptHeld === undefined ? null : acceptHeld)
  } catch (e) {
    await releaseCommitClaim(admin, input.importId, claimedAt)
    throw e
  }
  if ('error' in result) await releaseCommitClaim(admin, input.importId, claimedAt)
  return result
})

type CommitResult =
  | { ok: true; stats: Doc201BatchStats; renewalConflicts: Doc201RenewalConflictRow[]; datesMovedEarlier: Doc201EarlierDateRow[]; datesMovedEarlierUnverified?: true; source: Doc201ImportSource; sourceFilename: string; trackerDatesKept: Doc201TrackerDateKeptRow[] }
  | { error: string; unfinishedBlock?: true }

// Only the attempt that stamped the claim may clear it (a takeover after the
// lease stamps a new value). A failed release is logged and ignored: the lease
// expires on its own.
async function releaseCommitClaim(admin: Admin, importId: string, claimedAt: string): Promise<void> {
  const { error } = await (admin as any)
    .from('doc201_import_batches')
    .update({ commit_started_at: null })
    .eq('id', importId)
    .eq('commit_started_at', claimedAt)
  if (error) console.error('[doc201 import] commit claim release failed', { error })
}

// The batch no longer carries our claim on a staged plan (a takeover after the
// lease, or a Discard): nothing more may be written. Reload shows where it stands.
const CLAIM_LOST_RESULT: { error: string; unfinishedBlock: true } = {
  error: 'Another save took over this import. Reload the page to see where it stands.',
  unfinishedBlock: true,
}

// A guard refusal that points the admin at the Finish / saving notice: the flag
// tells the client to refresh so that notice is on screen. A failed check has
// nothing to show, so it carries no flag.
function blockedResult(blocked: string): { error: string; unfinishedBlock?: true } {
  return blocked === UNFINISHED_CHECK_FAILED ? { error: blocked } : { error: blocked, unfinishedBlock: true }
}

async function commitClaimedBatch(
  admin: Admin,
  userId: string,
  importId: string,
  batch: any,
  claimedAt: string,
  /** The ticks of this request; null when it sent none (Finish). */
  acceptHeld: AcceptedHeld[] | null,
): Promise<CommitResult> {
  const input = { importId }
  const source = sourceOf(batch.source)

  // A replay (Finish) of a batch a newer import has since overtaken would write
  // its older expiries back over the newer ones. The page hides Finish for such
  // a batch, but a server action is its own endpoint, so refuse here too. Our
  // own claim is on the row, so classify it as unclaimed: only supersession is
  // asked. Fails closed if the committed read fails.
  if (batch.commit_plan) {
    const { refs, failed } = await readCommittedAfter(admin, String(batch.created_at))
    if (failed) return { error: 'Could not check whether a newer import was saved. Nothing has been saved — please try again.' }
    const verdict = classifyUnfinished(
      { fileDate: typeof batch.file_date === 'string' ? batch.file_date : null, createdAt: String(batch.created_at), commitStartedAt: null },
      refs,
      Date.now(),
    )
    if (verdict.state === 'superseded') {
      return {
        error: 'A newer import was saved after this one stopped, so finishing it would put older dates back. Discard it instead (reload the page to see the Discard button).',
        unfinishedBlock: true,
      }
    }
  }

  const payload = batch.parsed_payload as {
    rows: Doc201ParsedRow[]
    fileDate: string | null
    absentOptionalColumns?: Doc201OptionalColumnKey[]
    ignoredDateColumns?: string[]
    fileDateConflict?: FileDateConflict | null
  }
  const fileDate: string | null = batch.file_date ?? payload.fileDate ?? null

  // Re-check the as-of date against history as it stands NOW. A preview can sit
  // open for hours, and the whole point of the preview notice is that the admin
  // decides with the facts in front of them — a duplicate that appeared since
  // then was never shown to anyone. Nothing has been written at this point, so
  // refusing costs one re-upload.
  //
  // First attempt only. Once commit_plan exists the write phase may have partly
  // landed, and a retry is how that converges — blocking it would strand the
  // half-written import, which is strictly worse than a duplicate as-of date.
  if (!batch.commit_plan) {
    // Same guard as the upload: another batch that stopped halfway must be
    // finished before this one diffs against the register. Excludes this batch;
    // a retry (commit_plan set) never gets here.
    const blocked = await unfinishedImportBlock(admin, input.importId)
    if (blocked) return blockedResult(blocked)

    const committed = await readsOrNull(() => loadCommittedBatchSummaries(admin))
    if (!committed) return { error: IMPORT_READ_FAILED }
    const conflictNow = checkFileDate(fileDate, committed)
    if (conflictWorsened(payload.fileDateConflict ?? null, conflictNow) && conflictNow) {
      const when = fileDateLabel(conflictNow.fileDate)
      return {
        error:
          conflictNow.kind === 'duplicate'
            ? `Another 201 list dated ${when} was committed while this preview was open. Nothing has been saved — upload the file again to see the new comparison.`
            : `A newer 201 list (${fileDateLabel(conflictNow.latestFileDate)}) was committed while this preview was open, so this ${when} file is now out of order. Nothing has been saved — upload it again to re-check.`,
      }
    }
  }

  // Match phase: rerun on every attempt from TODAY's employees. The write phase
  // uses the staged plan, and so do the reported match results (plan.matchStats);
  // this recompute is used for staging and for a plan that predates matchStats.
  const read = await readsOrNull(async () => ({
    ...(await resolveTypes(admin)),
    ...(await loadEmployeesLite(admin)),
    lescTypeId: await resolveLescTypeId(admin),
  }))
  if (!read) return { error: batch.commit_plan ? IMPORT_RETRY_READ_FAILED : IMPORT_READ_FAILED }
  const { typeIdByKey, reminderDaysByType, employees, licenseByEmployee, lescTypeId } = read
  const idx = buildEmployeeIndexes(employees)
  const employeesById = new Map(employees.map((e) => [e.id, e]))
  const mp = runMatchPhase(payload.rows, idx, employeesById)

  // Diff phase: reuse the stored plan on a retry, else compute fresh + persist it.
  let plan: CommitPlan
  if (batch.commit_plan) {
    plan = batch.commit_plan as CommitPlan
    // A second Confirm with other ticks must not quietly save the first ones.
    if (acceptHeld && acceptedKeys(acceptHeld) !== acceptedKeys(plan.acceptedHeld ?? [])) {
      return {
        error: 'This import had already started saving with the dates ticked the first time. Use Finish import to complete it that way.',
        unfinishedBlock: true,
      }
    }
    // A plan staged before the tracker dates were protected (it records no ticks) was never checked against them.
    if (plan.acceptedHeld === undefined) {
      const marks = await loadTrackerDates(admin, source)
      if (!marks) return { error: 'Could not check the dates from HR\u2019s tracker sheet. Nothing more has been saved \u2014 please try again.' }
      const undoes = plan.recordWrites.some((w) => {
        const mark = marks.get(`${w.employeeId}:${w.documentTypeId}`)
        // An update staged without prevExpiry is applied unconditionally by the database; an insert never overwrites.
        return mark !== undefined && w.expiry !== mark.expiry && (w.prevExpiry === mark.expiry || (w.op === 'update' && w.prevExpiry === undefined))
      })
      if (undoes) {
        return { error: 'This import was started before the dates from HR\u2019s tracker sheet were protected, and finishing it would put old dates back. Nothing more has been saved. Ask the app administrator to clear this stopped import, then upload the file again.' }
      }
    }
  } else {
    // First attempt: a code match whose file name is a different person that the
    // preview did not show (a code reassigned since, or a new guard) would first
    // appear on the done screen, after the dates were written. Refuse before
    // anything is written; a staged retry never gets here and replays its plan.
    const previewed = ((batch.stats as { codeNameMismatches?: Doc201CodeNameMismatch[] } | null)?.codeNameMismatches) ?? []
    const unseen = mp.codeNameMismatches.some((m) => !previewed.some((p) =>
      p.employeeId === m.employeeId && p.guardCode === m.guardCode && p.rowIndex === m.rowIndex))
    if (unseen) {
      return { error: 'A guard code in this file now points to a different person than when the preview was made. Nothing has been saved — upload the file again to see the new comparison.' }
    }
    const onFile = await readsOrNull(async () => ({
      currentByKey: await loadCurrentRecords(admin, mp.matched.map((m) => m.employeeId), Object.values(typeIdByKey)),
      previousImportDate: await loadPreviousImportDate(admin, input.importId),
    }))
    if (!onFile) return { error: IMPORT_READ_FAILED }
    const { currentByKey, previousImportDate } = onFile
    const renewals = await loadRenewalMaps(admin)
    if (!renewals) return { error: RENEWAL_CHECK_FAILED }
    const { pendingByKey, approvedExpiryByKey } = renewals
    const trackerByKey = await loadTrackerDates(admin, source)
    if (!trackerByKey) return { error: TRACKER_CHECK_FAILED }
    const accepted = (acceptHeld ?? []).map((a) => ({ key: `${a.employeeId}:${a.documentTypeId}`, existing: a.existing, incoming: a.incoming }))
    const diff = diffDoc201({ source, trackerByKey, acceptedHeld: accepted, matched: mp.matched, currentByKey, typeIdByKey, reminderDaysByType, today: fileDate ?? todayPHT(), previousImportDate, pendingByKey, approvedExpiryByKey, lescTypeId: lescTypeId ?? undefined, currentLicenseByEmployee: licenseByEmployee, absentOptionalColumns: payload.absentOptionalColumns ?? [] })
    plan = {
      recordWrites: diff.recordWrites,
      licenseWrites: diff.licenseWrites,
      events: diff.events,
      lescTypeId,
      diffStats: diff.stats,
      confirmedSubmissionIds: diff.confirmedSubmissionIds,
      confirmedSubmissionFences: diff.confirmedSubmissionFences,
      renewalConflicts: diff.renewalConflicts,
      datesMovedEarlier: diff.datesMovedEarlier,
      trackerDatesKept: diff.trackerDatesKept,
      trackerDatesAccepted: diff.trackerDatesAccepted,
      acceptedHeld: acceptHeld ?? [],
      sharedCodes: mp.sharedCodes,
      matchStats: stagedMatchStats(mp),
    }
    // Fenced like every later write: only on our own claim, and only while no
    // plan is staged. An attempt that computed its diff, then lost the claim to a
    // takeover that staged its own plan, matches no row here and stops without
    // overwriting that plan.
    const { data: staged, error: planError } = await (admin as any)
      .from('doc201_import_batches')
      .update({ commit_plan: plan })
      .eq('id', input.importId)
      .eq('status', 'preview')
      .eq('commit_started_at', claimedAt)
      .is('commit_plan', null)
      .select('id')
      .maybeSingle()
    if (planError) return { error: 'Failed to stage the commit plan; please retry.' }
    if (!staged) return CLAIM_LOST_RESULT
  }

  // ---- WRITE PHASE (idempotent, fenced, one transaction per call) ----
  // Every write goes through `doc201_apply_import_writes`, which in ONE
  // transaction (1) locks the batch row and checks it is still our claim on a
  // staged, uncommitted plan, (2) writes each record / licence conditionally on
  // the value the plan saw, and (3) inserts that write's history event if the
  // batch has none yet for the key. A write and its event therefore stand or
  // fall together: no crash can leave a record changed without its event, and
  // no admin edit between attempts can make a replay drop an event for a write
  // that did land (a row that moved on is "skipped" and keeps whatever event
  // it already has). The function never deletes events, and a stale or
  // discarded attempt is refused by the fence before it writes anything.
  //
  // Calls run one after another, in order: write chunks, then events with no
  // write of their own, then renewal confirmations (their own calls, so a plan
  // that only confirms still confirms). Each is replay-safe, so a failure just
  // stops here and Finish replays the whole plan.
  const bound = bindPlanEvents(plan, Object.values(typeIdByKey))
  const calls = chunkCommitCalls(bound, plan.confirmedSubmissionIds, plan.confirmedSubmissionFences)
  let writeError: string | null = null
  // Writes the plan could not apply because the value changed after it was
  // staged (see Doc201RecordWrite.prevExpiry), summed over the calls.
  let skippedChanged = 0
  // Submissions whose record marker could not be cleared because another transaction held the row at that instant
  // (doc201_apply_import_writes skips such a row instead of waiting). A skipped marker is NOT self-healing: performRenewalSubmit refuses any
  // non-null pending_renewal_id, so a CLEAR-ONLY call for exactly the skipped submissions (skippedMarkerIds) is sent once below (its step 2 then
  // waits for and locks the marked row before any submission lock); only a marker still skipped after it is counted here.
  let markersSkipped = 0
  // Confirmations the staging fence left pending (the submission moved after staging: reopened, promise edited): summed over the calls, logged below.
  let fenceSkipped = 0
  for (let i = 0; i < calls.length && !writeError; i++) {
    let call = calls[i]
    for (let attempt = 0; ; attempt++) {
      // As the committing editor (x-ew-actor reaches the RPC's employees writes): the employee edit history names them (#2746).
      const { data, error } = await (createAdminClientAs(userId) as any).rpc('doc201_apply_import_writes', {
        p: { batchId: input.importId, claimedAt, userId, lescTypeId: bound.lescTypeId, ...call },
      })
      if (error) {
        const text = typeof error.message === 'string' ? error.message : ''
        if (text.includes('doc201_batch_committed')) return { error: 'This import was already committed.' }
        if (text.includes('doc201_claim_lost')) return CLAIM_LOST_RESULT
        console.error('[doc201 import] write call failed', { chunkIndex: i, chunkCount: calls.length, code: error.code })
        writeError = 'Failed to save the changes.'
        break
      }
      skippedChanged += Number((data as { skipped?: unknown } | null)?.skipped) || 0
      fenceSkipped += Number((data as { fenceSkipped?: unknown } | null)?.fenceSkipped) || 0
      const skippedNow = Number((data as { markersSkipped?: unknown } | null)?.markersSkipped) || 0
      // The replay is CLEAR-ONLY: nothing is confirmed (confirmSubmissionIds = []), only the markers of the submissions the function names in
      // skippedMarkerIds are cleared, under a fresh status check inside the function that keeps the marker of a pending (reopened) or approved
      // submission. Unlike the old replay (the list cut to confirmedIds) it also reaches a REJECTED submission's marker (#2629), and it can never
      // confirm a submission HR reopened between the two calls. A result without the list (an older function) is not replayed: it is counted.
      const skippedIds = (data as { skippedMarkerIds?: unknown } | null)?.skippedMarkerIds
      if (skippedNow > 0 && attempt === 0 && Array.isArray(skippedIds) && skippedIds.length > 0) {
        call = { ...emptyCall(), clearMarkerSubmissionIds: skippedIds.filter((x): x is string => typeof x === 'string') }
        continue
      }
      markersSkipped += skippedNow
      break
    }
  }

  if (!writeError && skippedChanged > 0) {
    // Count only: no ids or names in logs.
    console.info('[doc201 import] writes left as they are because they changed after staging', { skippedChanged })
  }

  if (!writeError && fenceSkipped > 0) {
    // Count only: no ids or names in logs.
    console.info('[doc201 import] renewals left pending because they changed after staging', { fenceSkipped })
  }

  if (markersSkipped > 0) {
    // Count only: no ids or names in logs.
    console.warn('[doc201 import] renewal markers left in place because their record was busy, even after a replay', { markersSkipped })
  }

  if (writeError) return { error: `${writeError} The import was not committed; you can retry.` }

  // A tracker-sheet import records what it corrected, BEFORE the flip: a committed batch is never finished again, so a
  // mark missed here would leave those dates unprotected. Replay-safe.
  if (source === 'tracker_sheet') {
    const { error } = await (admin as any).rpc('doc201_mark_tracker_dates', { p_batch: input.importId, p_claimed_at: claimedAt })
    if (error) {
      const text = typeof error.message === 'string' ? error.message : ''
      if (text.includes('doc201_batch_committed')) return { error: 'This import was already committed.' }
      if (text.includes('doc201_claim_lost')) return CLAIM_LOST_RESULT
      console.error('[doc201 import] marking the tracker dates failed', { code: error.code })
      return { error: 'Failed to protect the dates from the tracker sheet. The import was not committed; you can retry.' }
    }
  }

  // The staged earlier-date list says what the plan meant to write. When the
  // write phase skipped anything (a record changed after staging), only rows
  // whose stored value now equals the file's date were really saved.
  let earlierDates = plan.datesMovedEarlier ?? []
  let earlierCount = plan.diffStats.datesMovedEarlier ?? 0
  let earlierUnverified = false
  if (skippedChanged > 0 && plan.datesMovedEarlier && plan.datesMovedEarlier.length > 0) {
    const savedNow = await keepSavedEarlierDates(admin, plan.datesMovedEarlier, plan.lescTypeId ?? lescTypeId, Object.values(typeIdByKey))
    if (savedNow) {
      earlierDates = savedNow
      earlierCount = savedNow.length
    } else {
      earlierUnverified = true
    }
  }

  const totalExpiredActiveScope = await countExpiredActiveScope(admin, fileDate ?? todayPHT(), Object.values(typeIdByKey))
  // The match results the plan was staged with (today's only for an older plan).
  const match = plan.matchStats ?? stagedMatchStats(mp)
  const stats: Doc201BatchStats = {
    rowsRead: payload.rows.length,
    matchedByCode: match.matchedByCode, matchedByName: match.matchedByName,
    unmatched: match.unmatchedRows.length, unmatchedRows: match.unmatchedRows, skippedTerminal: match.skippedTerminal,
    codeNameMismatches: match.codeNameMismatches,
    statusDisagreements: match.statusDisagreements ?? mp.statusDisagreements,
    // From the staged plan, which is what a retry writes from. NOT recomputed on a
    // retry: employee statuses/names/codes may have changed since staging. Only a
    // plan staged before this field existed falls back to today's match.
    sharedCodes: plan.sharedCodes ?? mp.sharedCodes,
    recordsCreated: plan.diffStats.recordsCreated, recordsUpdated: plan.diffStats.recordsUpdated,
    // ?? 0: a commit_plan staged by the previous deploy has no licence counters
    // (they folded into recordsCreated then), and replaying it must not write
    // `undefined` into the stats jsonb. Same reason licenseWrites is optional.
    licensesCreated: plan.diffStats.licensesCreated ?? 0,
    licensesUpdated: plan.diffStats.licensesUpdated ?? 0,
    // ?? zeroPerTypeStats(): same reason as the licence counters above — a
    // commit_plan staged by the previous deploy has no per-type map, and
    // replaying it must not write `undefined` into the stats jsonb.
    // Kept as staged: a plan staged before the ninth document keeps its seven-key map, which is how the freshness readers tell that batch
    // could not record the training certificate (lib/doc201/freshness.ts unrecordedColumns). The done screen fills the missing key itself.
    // A preview staged before the certificate existed (its rows have no training_sbr key) is re-diffed here and would persist a full map: drop
    // the key so that batch still reads as unable to record the certificate.
    perType: withoutUnreadTraining(plan.diffStats.perType ?? zeroPerTypeStats(), payload.rows),
    // Read back off the staged payload rather than re-parsing: the file is long
    // gone by commit time. `?? []` covers a preview staged by a deploy that
    // predates the field — same "carried everything" default the freshness
    // reader applies to a batch with no key at all.
    absentOptionalColumns: payload.absentOptionalColumns ?? [],
    ignoredDateColumns: payload.ignoredDateColumns ?? [],
    renewed: plan.diffStats.renewed, newlyExpired: plan.diffStats.newlyExpired, wentBlank: plan.diffStats.wentBlank,
    totalExpiredActiveScope,
    renewalConflicts: plan.diffStats.renewalConflicts,
    // ?? 0: a plan staged by an earlier deploy never counted these.
    datesMovedEarlier: earlierCount,
    skippedChangedSinceStaged: skippedChanged,
    // ?? 0: a plan staged by an earlier deploy held nothing back.
    trackerDatesKept: plan.diffStats.trackerDatesKept ?? 0,
  }

  // Stats + status flip written LAST, in one guarded UPDATE. Clears commit_plan.
  // Fenced on our own claim and on a still-staged plan: if the lease ran out and
  // another attempt took the batch over, or an admin discarded it (which clears
  // both), this (stale) run must not finalize it.
  const { data: flipped, error: flipError } = await (admin as any).from('doc201_import_batches')
    .update({ status: 'committed', imported_at: new Date().toISOString(), imported_by: userId, stats, commit_plan: null })
    .eq('id', input.importId).eq('status', 'preview').eq('commit_started_at', claimedAt)
    .not('commit_plan', 'is', null)
    .select('id')
    .maybeSingle()
  if (flipError) return { error: 'Records written but finalizing the batch failed — contact an admin.' }
  if (!flipped) return CLAIM_LOST_RESULT

  // A retry replays the plan, so its licence type id (recorded at staging) wins.
  const docLabelByTypeId = buildDocLabelByTypeId(typeIdByKey, plan.lescTypeId ?? lescTypeId)
  const renewalConflictRows = resolveDocRows(plan.renewalConflicts, employeesById, docLabelByTypeId)
  const datesMovedEarlierRows = resolveDocRows(earlierDates, employeesById, docLabelByTypeId)
  const trackerDatesKeptRows = resolveTrackerRows(plan.trackerDatesKept ?? [], employeesById, docLabelByTypeId)

  // Names stay out of the audit trail: the shared-code groups, code-name mismatches, status disagreements and unmatched rows list them (the unmatched count stays).
  await logAuditEvent({ action: 'doc201_import.commit', resourceType: 'doc201_import', resourceId: input.importId, metadata: { source, trackerDatesKept: stats.trackerDatesKept, trackerDatesAccepted: plan.trackerDatesAccepted ?? 0, stats: { ...stats, sharedCodes: undefined, codeNameMismatches: undefined, statusDisagreements: undefined, unmatchedRows: undefined } } }).catch(() => {})
  await notifyDroppedColumns(admin, {
    importId: input.importId,
    absent: stats.absentOptionalColumns ?? [],
    fileDate,
    sourceFilename: (batch as { source_filename?: string | null }).source_filename ?? 'the 201 list',
  })
  revalidatePath(EXPIRING_FILES_PATH)
  return { ok: true, stats, renewalConflicts: renewalConflictRows, datesMovedEarlier: datesMovedEarlierRows, source, sourceFilename: (batch as { source_filename?: string | null }).source_filename ?? '', trackerDatesKept: trackerDatesKeptRows, ...(earlierUnverified ? { datesMovedEarlierUnverified: true as const } : {}) }
}

/** Of the staged earlier dates, the ones whose stored expiry NOW equals the
 *  file's date (record types from employee_document_records, the security
 *  licence from employees.license_expiry_date). Null when the re-read failed:
 *  the caller then keeps the staged list and tells the admin it is unverified. */
async function keepSavedEarlierDates(
  admin: Admin,
  staged: Doc201EarlierDate[],
  lescTypeId: string | null | undefined,
  recordTypeIds: string[],
): Promise<Doc201EarlierDate[] | null> {
  const isLesc = (d: Doc201EarlierDate) => !!lescTypeId && d.documentTypeId === lescTypeId
  const recordEmployees = [...new Set(staged.filter((d) => !isLesc(d)).map((d) => d.employeeId))]
  const licenceEmployees = [...new Set(staged.filter(isLesc).map((d) => d.employeeId))]
  try {
    const records = await selectInChunksStrict<{ employee_id: string; document_type_id: string; expiry_date: string | null }>(
      recordEmployees,
      (chunk) => admin.from('employee_document_records').select('employee_id, document_type_id, expiry_date').in('document_type_id', recordTypeIds).in('employee_id', chunk),
    )
    const licences = await selectInChunksStrict<{ id: string; license_expiry_date: string | null }>(
      licenceEmployees,
      (chunk) => admin.from('employees').select('id, license_expiry_date').in('id', chunk),
    )
    const recordNow = new Map(records.map((r) => [`${r.employee_id}:${r.document_type_id}`, r.expiry_date]))
    const licenceNow = new Map(licences.map((r) => [r.id, r.license_expiry_date]))
    return staged.filter((d) => (isLesc(d) ? licenceNow.get(d.employeeId) : recordNow.get(`${d.employeeId}:${d.documentTypeId}`)) === d.incoming)
  } catch (e) {
    console.error('[doc201 import] could not re-read saved earlier dates', e instanceof Error ? e : undefined)
    return null
  }
}

// ---- discardDoc201Import: drop a stuck batch a newer import has superseded ----
// A batch that stopped halfway and was then overtaken by a later committed
// import must NOT be finished: its older expiries would land on top of the
// newer ones. Clearing commit_plan turns it back into a throwaway preview, which
// the 7-day prune removes (that prune keeps any row that owns events — those
// stay as history). The claim stamp is cleared with it: the apply function's
// fence needs a staged plan AND our stamp, so a stale attempt that is still
// running finds nothing to write against once this lands. Everything is re-checked here: the page's classification
// is only a hint and may be minutes old.
export const discardDoc201Import = withRateLimit(null, async (
  _user,
  input: { importId: string },
): Promise<{ ok: true } | { error: string }> => {
  const gate = await requireAdminSectionEdit('deployment', 'discard 201 file imports')
  if (!gate.ok) return { error: gate.error }
  const admin = createAdminClient()

  const { data: batch, error: readError } = await (admin as any)
    .from('doc201_import_batches')
    .select('id, file_date, created_at, commit_started_at')
    .eq('id', input.importId)
    .eq('status', 'preview')
    .not('commit_plan', 'is', null)
    .maybeSingle()
  if (readError) {
    console.error('[doc201 import] discard read failed', { error: readError })
    return { error: 'Could not discard the import. Nothing was changed — please try again.' }
  }
  if (!batch) return { error: 'This import is no longer waiting to be finished. Reload the page.' }

  const { refs, failed } = await readCommittedAfter(admin, String(batch.created_at))
  if (failed) return { error: 'Could not discard the import. Nothing was changed — please try again.' }
  const verdict = classifyUnfinished(
    {
      fileDate: typeof batch.file_date === 'string' ? batch.file_date : null,
      createdAt: String(batch.created_at),
      commitStartedAt: typeof batch.commit_started_at === 'string' ? batch.commit_started_at : null,
    },
    refs,
    Date.now(),
  )
  if (verdict.state === 'saving') return { error: 'This import is still saving. Wait a few minutes, then reload the page.' }
  if (verdict.state !== 'superseded') return { error: 'This import is not out of date, so it cannot be discarded. Use Finish import instead.' }

  const staleBefore = new Date(Date.now() - DOC201_COMMIT_LEASE_MINUTES * 60_000).toISOString()
  const { data: cleared, error } = await (admin as any)
    .from('doc201_import_batches')
    .update({ commit_plan: null, commit_started_at: null })
    .eq('id', input.importId)
    .eq('status', 'preview')
    .or(`commit_started_at.is.null,commit_started_at.lt.${staleBefore}`)
    .select('id')
    .maybeSingle()
  if (error) {
    console.error('[doc201 import] discard failed', { error })
    return { error: 'Could not discard the import. Nothing was changed — please try again.' }
  }
  // Zero rows: it flipped, was discarded already, or a commit claimed it meanwhile.
  if (!cleared) return { error: 'This import changed while you were discarding it. Reload the page.' }

  await logAuditEvent({ action: 'doc201_import.discard', resourceType: 'doc201_import', resourceId: input.importId }).catch(() => {})
  return { ok: true }
})

/**
 * Tell the people who can actually fix it that this import dropped a column.
 *
 * The preview already says so, but only to the person running the import, at
 * the one moment they are focused on getting the file in — and a preview
 * notice does not survive the page unload. Whoever has to ask HR to restore
 * the column in the export template (deployment, and for APE / Chest PA the
 * medical officer) never heard about it at all. This is that telling.
 *
 * Runs AFTER the status flip on purpose: the freshness read then sees the
 * just-committed batch as batches[0], so `asOf` already accounts for it and
 * `droppedFrom` counts it — the alert can say "the last 3 exports in a row"
 * rather than "the last 2, plus this one".
 *
 * Every failure path here is swallowed. A committed import is a committed
 * import; a notification that could not be built or sent must never turn a
 * successful commit into an error the admin will retry.
 */
async function notifyDroppedColumns(
  admin: ReturnType<typeof createAdminClient>,
  input: {
    importId: string
    absent: readonly Doc201OptionalColumnKey[]
    fileDate: string | null
    sourceFilename: string
  },
): Promise<void> {
  if (input.absent.length === 0) return
  try {
    const freshness = await getDoc201Freshness(admin)
    // Null right after a commit means the freshness read itself failed (it
    // degrades to the empty state rather than throwing). Saying "no import on
    // record" one second after committing one would be worse than silence.
    if (!freshness.newestImport) return

    const dropped = freshnessFor(freshness, input.absent as Doc201GridKey[])
    const alert = droppedColumnsAlert({
      dropped,
      importedOn: freshness.newestImport,
      fileDate: input.fileDate,
      sourceFilename: input.sourceFilename,
    })
    if (!alert) return

    // A column that has ALREADY outlived the whole-import staleness threshold
    // is no longer a hiccup — the cron's column_stale kind will start paging
    // about it, and this import just confirmed it is still missing.
    const worstLag = Math.max(...dropped.map((t) => t.lagDays))
    await notifyAdmins({
      allFailed: 'queue',
      type: 'doc201_import.columns_dropped',
      priority: worstLag > DOC201_IMPORT_STALE_DAYS ? 'high' : 'medium',
      resourceType: 'doc201_import',
      resourceId: input.importId,
      title: alert.title,
      body: alert.body,
      payload: {
        absentColumns: [...input.absent],
        labels: dropped.map((t) => t.label),
        worstLagDays: worstLag,
        droppedFrom: Object.fromEntries(dropped.map((t) => [t.key, t.droppedFrom])),
        fileDate: input.fileDate,
      },
    })
  } catch (e) {
    console.error('[doc201 import] dropped-column notification failed:', e)
  }
}

// ---- local helpers ----

/** Runs reads the import cannot go on without; null when one failed. Only reads go in, so no control flow is caught. */
async function readsOrNull<T>(reads: () => Promise<T>): Promise<T | null> {
  try {
    return await reads()
  } catch (e) {
    console.error('[doc201 import] read failed', e instanceof Error ? e : undefined)
    return null
  }
}

/** A failed read (an error, or an error-less status 0 reply) must never pass for "nothing on file". */
function assertRead({ error, status }: { error: { message: string } | null; status?: number }): void {
  if (error) throw new Error(error.message)
  if (status === 0) throw new Error('Request never reached the server')
}

async function resolveTypes(admin: Admin): Promise<{
  typeIdByKey: Record<Doc201DocKey, string>
  reminderDaysByType: Record<Doc201DocKey, number[]>
}> {
  const res = await admin.from('document_types').select('id, key, reminder_days').in('key', DOC201_DOC_KEYS as unknown as string[])
  assertRead(res)
  const { data } = res
  const typeIdByKey = {} as Record<Doc201DocKey, string>
  const reminderDaysByType = {} as Record<Doc201DocKey, number[]>
  for (const r of (data ?? []) as { id: string; key: Doc201DocKey; reminder_days: number[] | null }[]) {
    typeIdByKey[r.key] = r.id
    reminderDaysByType[r.key] = r.reminder_days ?? [60, 30, 7]
  }
  for (const k of DOC201_DOC_KEYS) if (!typeIdByKey[k]) throw new Error(`document_types missing key ${k}`)
  return { typeIdByKey, reminderDaysByType }
}

/** Pages every employee once, returning BOTH the match-phase lite rows and the
 *  current licence expiry per employee. license_expiry_date rides this existing
 *  scan rather than a second pass — the LESC diff needs a before-value for the
 *  same population the matcher already walks. Presence of a key means "employee
 *  loaded"; the value may be null ("no licence on file"). */
async function loadEmployeesLite(admin: Admin): Promise<{
  employees: Doc201EmployeeLite[]
  licenseByEmployee: Map<string, string | null>
}> {
  const employees: Doc201EmployeeLite[] = []
  const licenseByEmployee = new Map<string, string | null>()
  const rows = await fetchAllRows<{ id: string; guard_code: string | null; full_name: string | null; status: string | null; license_expiry_date: string | null }>(
    () => admin.from('employees').select('id, guard_code, full_name, status, license_expiry_date'),
  )
  for (const r of rows) {
    employees.push({ id: r.id, guardCode: r.guard_code, fullName: r.full_name, status: r.status })
    licenseByEmployee.set(r.id, r.license_expiry_date)
  }
  return { employees, licenseByEmployee }
}

/** document_types.id for `security_license`. The row is seeded, but a MISSING
 *  row degrades to null rather than throwing: it must disable the LESC channel,
 *  never abort an otherwise-valid import. A failed read throws. */
async function resolveLescTypeId(admin: Admin): Promise<string | null> {
  const res = await admin.from('document_types').select('id').eq('key', 'security_license').maybeSingle()
  assertRead(res)
  const { data } = res
  return (data as { id: string } | null)?.id ?? null
}

// Existence-aware: returns EVERY existing record for the record-backed types (including
// rows whose expiry_date is NULL). Presence in the map = the record exists —
// which stops the diff from mis-classifying a null-expiry row as an insert.
async function loadCurrentRecords(admin: Admin, employeeIds: string[], typeIds: string[]): Promise<Map<string, string | null>> {
  const rows = await selectInChunksStrict<{ employee_id: string; document_type_id: string; expiry_date: string | null }>(
    employeeIds,
    (chunk) => admin.from('employee_document_records').select('employee_id, document_type_id, expiry_date').in('document_type_id', typeIds).in('employee_id', chunk),
  )
  const map = new Map<string, string | null>()
  for (const r of rows) map.set(`${r.employee_id}:${r.document_type_id}`, r.expiry_date)
  return map
}

// Baseline "previous import" date for the newly-expired window. Falls back to
// the prior committed batch's imported_at date when its filename carried no
// parseable date (else newly_expired would be silently suppressed).
async function loadPreviousImportDate(admin: Admin, excludeId?: string): Promise<string | null> {
  let q = (admin as any).from('doc201_import_batches').select('file_date, imported_at').eq('status', 'committed').order('imported_at', { ascending: false }).limit(1)
  if (excludeId) q = q.neq('id', excludeId)
  const res = await q.maybeSingle()
  assertRead(res)
  const { data } = res
  if (!data) return null
  const fd = data.file_date as string | null
  if (fd) return fd
  const importedAt = data.imported_at as string | null
  return importedAt ? importedAt.slice(0, 10) : null
}

// Committed batches for the as-of-date check. Committed only — a stale preview
// row is not history. 100 is far above the real count (4 as of 2026-08-12, a
// biweekly cadence) and bounds the read regardless.
async function loadCommittedBatchSummaries(admin: Admin): Promise<CommittedBatchSummary[]> {
  const res = await (admin as any)
    .from('doc201_import_batches')
    .select('file_date, imported_at, source_filename')
    .eq('status', 'committed')
    .order('imported_at', { ascending: false })
    .limit(100)
  assertRead(res)
  const { data } = res
  return ((data ?? []) as any[]).map((b) => ({
    fileDate: b.file_date ?? null,
    importedAt: b.imported_at,
    sourceFilename: b.source_filename ?? null,
  }))
}

/** Preview rows older than this are abandoned, not pending. */
const PREVIEW_TTL_DAYS = 7

// Abandoned previews are dead weight: Cancel is client-side only and closing the
// tab leaves nothing behind either, so every un-confirmed upload keeps its full
// parsed payload (~660 KB — 11k rows of JSON) forever.
//
// `employee_document_events.batch_id` is ON DELETE CASCADE, so deleting the
// wrong batch row silently deletes its import history. The decision therefore
// lives in ONE database function (doc201_prune_abandoned_previews), not in
// client-side reads that a row cap could truncate: it locks its candidates and
// deletes only previews that are old, were never claimed or staged, and own no
// events. Age is read from created_at (preview rows have no imported_at). On any
// error nothing is deleted; the upload that triggered this is already staged.
async function pruneAbandonedPreviews(admin: Admin, keepId: string): Promise<void> {
  const cutoff = new Date(Date.now() - PREVIEW_TTL_DAYS * 86400_000).toISOString()
  const { data, error } = await (admin as any).rpc('doc201_prune_abandoned_previews', { p_keep: keepId, p_cutoff: cutoff })
  if (error) {
    console.error('[doc201 import] preview prune failed', { code: error.code })
    return
  }
  const deleted = typeof data === 'number' ? data : 0
  if (deleted <= 0) return
  await logAuditEvent({
    action: 'doc201_import.prune_previews',
    resourceType: 'doc201_import',
    resourceId: keepId,
    metadata: { deleted, olderThanDays: PREVIEW_TTL_DAYS },
  }).catch(() => {})
}

// Total expired docs (past expiry) across active-scope employees, scoped to the
// doc201 types so unrelated expired document types don't inflate the headline.
// null = the count could not be read (never 0). It runs after the writes, so it never throws.
async function countExpiredActiveScope(admin: Admin, today: string, typeIds: string[]): Promise<number | null> {
  try {
    const { count, error } = await (admin as any)
      .from('employee_document_records')
      .select('id, employees!employee_id!inner(status)', { count: 'exact', head: true })
      .in('document_type_id', typeIds)
      .lt('expiry_date', today)
      .not('employees.status', 'in', `(${(EMPLOYEE_INACTIVE_STATUSES as readonly string[]).join(',')})`)
    if (error) {
      console.error('[doc201 import] expired total count failed', { code: error.code })
      return null
    }
    return typeof count === 'number' ? count : null
  } catch (e) {
    console.error('[doc201 import] expired total count failed', e instanceof Error ? e : undefined)
    return null
  }
}
