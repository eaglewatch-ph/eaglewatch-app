'use server'

// Server actions of received originals: the "Originals received" upload (the second card of the 201 import page) and the
// "Receive originals" screen (one guard, several papers at once). Upload: the sheet is read in the browser; only guard code,
// name, dates, flags and the documents to verify arrive here. The upload first loads the sheet's new expiry dates
// (doc201_sheet_date_apply, #595), then the originals: every receipt goes through doc201_sheet_original_receive, which refuses an
// overtaken upload and then calls doc201_record_hard_copy, the writer behind the one-by-one "hard copy received" button, so its
// lock, generation compare-and-swap and date checks all apply.

import { createHash, createHmac, randomUUID, timingSafeEqual } from 'crypto'
import * as Sentry from '@sentry/nextjs'
import { revalidatePath } from 'next/cache'
import { requireDocumentEdit } from '@/lib/admin-rbac/document-edit'
import { requireAdminSectionEdit } from '@/lib/admin-rbac/require'
import { gate, rateLimitError } from '@/lib/rate-limit/wrap'
import { createAdminClient } from '@/lib/supabase/admin'
import { createClient } from '@/lib/supabase/server'
import { loadCopyStatus } from '@/lib/doc201/copy-status'
import { recordHardCopyAs } from '@/lib/doc201/record-hard-copy'
import { toReceivePapers, type ReceivePaper } from '@/lib/doc201/receive-papers'
import type { RecordHardCopyInput } from '@/lib/doc201/copy-actions'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { logAuditEvent } from '@/lib/audit-log'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import { isIsoDate } from '@/lib/store-shifts/date-range'
import { UUID_RE } from '@/lib/doc201/copy-messages'
import { revalidateDoc201CopyPages, revalidateDoc201CopyPagesBulk } from '@/lib/doc201/revalidate-pages'
import { planOriginals, type OriginalsPlan, type OriginalsToMark } from '@/lib/doc201/originals-plan'
import { planSheetDates, withDatesApplied, type SheetDateChange, type SheetDates } from '@/lib/doc201/originals-dates'
import { latestApprovedExpiry, type Doc201ApprovedSubmission } from '@/lib/doc201/renewal'
import { crossedReminderTiers } from '@/lib/employees/documents-pure'
import {
  ORIGINALS_CODE_MAX,
  ORIGINALS_DOC_KEYS,
  ORIGINALS_FLAGS,
  ORIGINALS_NAME_MAX,
  type OriginalsDoc,
  type OriginalsDocKey,
  type OriginalsRow,
} from '@/lib/doc201/originals-sheet'
import { toSheetCheckSync } from '@/lib/doc201/sheet-checks'

const MAX_ROWS = 5000
const SYNC_CALLS = 3
const MAX_CHUNK = 200
const IN_FLIGHT = 8
const MAX_PAPERS = 30
const NOTE = "From HR's 201 tracker sheet"

const PREVIEW_FAILED = 'Could not check the sheet against the app — try again. Nothing was saved.'
const PAPERS_FAILED = "Could not load this guard's papers — try again."
const TO_CHECK_FAILED = 'The To check list could not be updated — try again.'
const TO_CHECK_SUPERSEDED = 'A newer upload already updated the To check list. To use this file instead, upload it again.'

/** What the preview offers to save, signed; `versionSignature` is null for a paper whose date is to change (the date save makes its version). */
export type SignedOriginal = OriginalsToMark & { signature: string; versionSignature: string | null }
export type SignedPlan = Omit<OriginalsPlan, 'toMark'> & { toMark: SignedOriginal[] }
export type SignedDates = Omit<SheetDates, 'toChange'> & { toChange: (SheetDateChange & { signature: string })[] }
/** `datesDone` is what recordOriginalsChunk asks for: null while the upload has a date without a final answer. */
export type OriginalsPreview = SignedPlan & { dates: SignedDates; afterDates: SignedPlan | null; importId: string; uploadToken: string; datesDone: string | null }
/** Every date the upload offered, in order, each with the signature its final answer got. */
export type DatesProof = { uploadToken: string; papers: { employeeId: string; docKey: string; signature: string }[] }
export type OriginalsItem = Pick<SignedOriginal, 'employeeId' | 'docKey' | 'generation' | 'receivedOn' | 'expiry' | 'signature' | 'versionSignature'>
export type OriginalsOutcome = 'marked' | 'already_or_changed' | 'refused' | 'superseded' | 'failed'
export type SheetDateItem = Pick<SignedDates['toChange'][number], 'employeeId' | 'docKey' | 'generation' | 'appExpiry' | 'sheetExpiry' | 'signature'>
export type SheetDateOutcome = 'changed' | 'already' | 'held' | 'stale' | 'superseded' | 'failed'
/** The answers of doc201_sheet_date_apply that hold a date back. */
const DATE_HELD = new Set(['pending_renewal', 'approved_renewal', 'app_right', 'before_issue', 'not_allowed'])

/** Document edit rights (the gate of the one-by-one button) AND edit rights on the page's own section. */
async function gateOriginals(): Promise<{ ok: true; userId: string } | { ok: false; error: string }> {
  const documents = await requireDocumentEdit()
  if (!documents.ok) return documents
  const page = await requireAdminSectionEdit('deployment', 'record received originals')
  if (!page.ok) return { ok: false, error: page.error }
  const userId = documents.userId
  const limit = await gate('default_server_action', `user:${userId}`, { userId, resourceType: 'doc201_hard_copy_receipts' })
  if (!limit.allowed) return { ok: false, error: rateLimitError(limit, 'default_server_action').message }
  return { ok: true, userId }
}

const isDocKey = (v: unknown): v is OriginalsDocKey => ORIGINALS_DOC_KEYS.includes(v as OriginalsDocKey)
const isUuid = (v: unknown): v is string => typeof v === 'string' && UUID_RE.test(v)
const dateOrNull = (v: unknown): v is string | null => v === null || isIsoDate(v as string)
const textUpTo = (v: unknown, max: number): v is string => typeof v === 'string' && v.length <= max

/** One upload: its number, the latest To check sync its preview saw (null = not read) and the hashes of its rows and date papers. */
type Upload = { importId: string; seenSync: number | null; rowsHash: string; datesHash: string }

// The upload is bound to the preview that gave it, signed here for the person who previewed: the token covers the sync it saw, its
// rows and the papers whose date it offers to change, and each paper it offers is signed under its import id. So an older upload cannot say it saw a newer sync, or save its
// rows and papers under a newer upload's number. A paper's record version is signed apart: the date save makes new ones.
function sign(parts: string[]): string {
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY
  if (!key) throw new Error('doc201 originals: no signing key')
  return createHmac('sha256', key).update(parts.join('|')).digest('hex')
}

/** `given` is the signature of these parts. */
function isSigned(given: unknown, parts: string[]): boolean {
  if (typeof given !== 'string') return false
  try {
    const a = Buffer.from(given)
    const b = Buffer.from(sign(parts))
    return a.length === b.length && timingSafeEqual(a, b)
  } catch {
    return false
  }
}

const uploadParts = (importId: string, seen: string, rowsHash: string, datesHash: string, userId: string) =>
  ['doc201-sheet-upload', importId, seen, rowsHash, datesHash, userId]
/** A date of this upload got a final answer. */
const settledParts = (importId: string, userId: string, i: { employeeId: string; docKey: string }) =>
  ['doc201-sheet-settled', importId, userId, i.employeeId, i.docKey]
/** Every date of this upload got one, or it has none. */
const datesDoneParts = (importId: string, userId: string) => ['doc201-sheet-dates-done', importId, userId]
const dateParts = (importId: string, userId: string, i: Omit<SheetDateItem, 'signature'>) =>
  ['doc201-sheet-date', importId, userId, i.employeeId, i.docKey, i.generation ?? '', i.appExpiry ?? '', i.sheetExpiry]
const originalParts = (importId: string, userId: string, i: Pick<OriginalsItem, 'employeeId' | 'docKey' | 'receivedOn' | 'expiry'>) =>
  ['doc201-sheet-original', importId, userId, i.employeeId, i.docKey, i.receivedOn, i.expiry]
const versionParts = (importId: string, userId: string, i: { employeeId: string; docKey: string }, generation: string) =>
  ['doc201-sheet-version', importId, userId, i.employeeId, i.docKey, generation]

/** Of the rows as readRows rebuilds them. */
const hashRows = (rows: OriginalsRow[]) => createHash('sha256').update(JSON.stringify(rows)).digest('hex')
/** Which papers have a date to change, in order. */
const hashDated = (papers: { employeeId: string; docKey: string }[]) =>
  createHash('sha256').update(JSON.stringify(papers.map((p) => [p.employeeId, p.docKey]))).digest('hex')

function signUpload({ importId, seenSync, rowsHash, datesHash }: Upload, userId: string): string {
  const seen = seenSync === null ? '' : String(seenSync)
  return `${importId}|${seen}|${rowsHash}|${datesHash}|${sign(uploadParts(importId, seen, rowsHash, datesHash, userId))}`
}

/** The upload of a token signed here for this user; null for anything else. */
function readUpload(token: unknown, userId: string): Upload | null {
  const parts = typeof token === 'string' ? token.split('|') : []
  if (parts.length !== 5) return null
  const [importId, seen, rowsHash, datesHash, signature] = parts
  if (!isSigned(signature, uploadParts(importId, seen, rowsHash, datesHash, userId))) return null
  return { importId, seenSync: seen === '' ? null : Number(seen), rowsHash, datesHash }
}

/** `datesDone` of the proof's upload, when the list is exactly its date papers and each got a final answer; else null. */
function proveDates(proof: DatesProof, userId: string): string | null {
  const upload = readUpload(proof.uploadToken, userId)
  const papers = proof.papers
  if (!upload || !Array.isArray(papers) || !papers.every(Boolean) || hashDated(papers) !== upload.datesHash) return null
  return papers.every((p) => isSigned(p.signature, settledParts(upload.importId, userId, p))) ? sign(datesDoneParts(upload.importId, userId)) : null
}

/** The preview with everything it offers to save signed. */
function signOffered(
  { dates, afterDates, ...plan }: OriginalsPlan & { dates: SheetDates; afterDates: OriginalsPlan | null }, importId: string, userId: string,
): Omit<OriginalsPreview, 'importId' | 'uploadToken' | 'datesDone'> {
  const paperOf = (p: { employeeId: string; docKey: string }) => `${p.employeeId}|${p.docKey}`
  const dated = new Set(dates.toChange.map(paperOf))
  const signed = (p: OriginalsPlan): SignedPlan => ({
    ...p,
    toMark: p.toMark.map((i) => ({
      ...i,
      signature: sign(originalParts(importId, userId, i)),
      versionSignature: dated.has(paperOf(i)) ? null : sign(versionParts(importId, userId, i, i.generation)),
    })),
  })
  return {
    ...signed(plan),
    afterDates: afterDates && signed(afterDates),
    dates: { ...dates, toChange: dates.toChange.map((c) => ({ ...c, signature: sign(dateParts(importId, userId, c)) })) },
  }
}

function readDoc(d: any): OriginalsDoc | null {
  if (!d || !isDocKey(d.key) || !dateOrNull(d.expiry) || !dateOrNull(d.passed)) return null
  if (!Array.isArray(d.flags) || d.flags.length > ORIGINALS_FLAGS.length || !d.flags.every((f: any) => ORIGINALS_FLAGS.includes(f))) return null
  return { key: d.key, expiry: d.expiry, passed: d.passed, flags: d.flags }
}

/** The client's rows, rebuilt field by field; null when anything is not the shape the sheet reader produces. */
function readRows(input: unknown): OriginalsRow[] | null {
  if (!Array.isArray(input) || input.length > MAX_ROWS) return null
  const rows: OriginalsRow[] = []
  for (const r of input as any[]) {
    if (!r || !Number.isSafeInteger(r.rowNo) || r.rowNo < 1 || typeof r.active !== 'boolean') return null
    if (!textUpTo(r.guardCode, ORIGINALS_CODE_MAX) || !textUpTo(r.name, ORIGINALS_NAME_MAX)) return null
    if (!Array.isArray(r.docs) || r.docs.length > ORIGINALS_DOC_KEYS.length) return null
    const docs = (r.docs as any[]).map(readDoc)
    if (docs.some((d) => d === null)) return null
    if (!Array.isArray(r.verify) || r.verify.length > ORIGINALS_DOC_KEYS.length || !r.verify.every(isDocKey)) return null
    rows.push({ rowNo: r.rowNo, guardCode: r.guardCode, name: r.name, active: r.active, docs: docs as OriginalsDoc[], verify: r.verify })
  }
  return rows
}

/** What planOriginals reads from the app; `alsoRead` joins the same round of reads. Any failed read throws. */
async function readApp<T>(rows: OriginalsRow[], alsoRead: (admin: any, keyOfType: Map<string, OriginalsDocKey>) => Promise<T>) {
  const admin = createAdminClient() as any
  // Whole tables filtered by document (no guard id list), paged to the end; any failed page throws.
  const types = await fetchAllRows<any>(() => admin.from('document_types').select('id, key').in('key', [...ORIGINALS_DOC_KEYS]))
  const keyOfType = new Map<string, OriginalsDocKey>(types.map((t) => [t.id, t.key]))
  const [employees, records, receipts, also] = await Promise.all([
    fetchAllRows<any>(() => admin.from('employees').select('id, guard_code, previous_guard_codes, full_name, status')),
    fetchAllRows<any>(() => admin.from('employee_document_records')
      .select('id, employee_id, document_type_id, expiry_date, issue_date, generation')
      .in('document_type_id', [...keyOfType.keys()])),
    fetchAllRows<any>(() => admin.from('doc201_hard_copy_receipts')
      .select('id, employee_id, doc_key, action, clears_id, for_generation')
      .in('doc_key', [...ORIGINALS_DOC_KEYS])
      .in('action', ['received', 'cleared'])
      .not('for_generation', 'is', null)),
    alsoRead(admin, keyOfType),
  ])
  const input = {
    rows,
    employees: employees.map((e) => ({ id: e.id, guardCode: e.guard_code, previousGuardCodes: e.previous_guard_codes, fullName: e.full_name, status: e.status })),
    records: records.map((r) => ({
      employeeId: r.employee_id, docKey: keyOfType.get(r.document_type_id)!, expiryDate: r.expiry_date, issueDate: r.issue_date, generation: r.generation,
    })),
    receipts: receipts.map((r) => ({
      id: Number(r.id), employeeId: r.employee_id, docKey: r.doc_key, action: r.action,
      clearsId: r.clears_id === null ? null : Number(r.clears_id), forGeneration: r.for_generation,
    })),
    today: getRequestTodayPHT(),
  }
  return { input, also, keyOfType }
}

/** The rows against the app as it is now: after a run, for the To check list. */
async function planFromApp(rows: OriginalsRow[]): Promise<OriginalsPlan> {
  return planOriginals((await readApp(rows, async () => null)).input)
}

type Renewal = Doc201ApprovedSubmission & { status: string; claim_id: string | null }

/** The preview: the plan, the sheet's new dates, and the plan as it would be with them in (null when none changes). */
async function previewFromApp(rows: OriginalsRow[]): Promise<OriginalsPlan & { dates: SheetDates; afterDates: OriginalsPlan | null }> {
  const { input, also: [renewals, answers], keyOfType } = await readApp(rows, (admin, types) => Promise.all([
    fetchAllRows<Renewal>(() => admin.from('doc201_renewal_submissions')
      .select('id, employee_id, document_type_id, status, proposed_expiry, approved_expiry, decided_at, claim_id')
      .in('status', ['pending', 'approved'])
      .in('document_type_id', [...types.keys()])),
    fetchAllRows<any>(() => admin.from('doc201_sheet_checks')
      .select('id, employee_id, doc_key, sheet_expiry, app_expiry')
      .eq('decision', 'app_right')
      .is('closed_at', null)
      .in('doc_key', [...ORIGINALS_DOC_KEYS])),
  ]))
  const plan = planOriginals(input)
  const approved = latestApprovedExpiry(renewals.filter((s) => s.status === 'approved'))
  const dates = planSheetDates({
    plan,
    records: input.records,
    approved: new Map([...approved].map(([key, expiry]) => {
      const [employeeId, typeId] = key.split(':')
      return [`${employeeId}:${keyOfType.get(typeId)}`, expiry]
    })),
    // As the database function reads it: waiting for review, or approved and still being applied.
    pending: renewals.filter((s) => s.status === 'pending' || !!s.claim_id).map((s) => ({ employeeId: s.employee_id, docKey: keyOfType.get(s.document_type_id)! })),
    appRight: answers.map((a) => ({ employeeId: a.employee_id, docKey: a.doc_key, sheetExpiry: a.sheet_expiry, appExpiry: a.app_expiry })),
    today: input.today,
  })
  const afterDates = dates.toChange.length ? planOriginals({ ...input, records: withDatesApplied(input.records, dates.toChange) }) : null
  return { ...plan, dates, afterDates }
}

/**
 * The latest To check sync so far (0 = none), so the database can refuse a retry of this upload after a newer one. Null when it
 * cannot be read (also before migration 20270326100000 is live): the preview still works.
 */
async function latestSync(): Promise<number | null> {
  const { data, error } = await (createAdminClient() as any).from('doc201_sheet_check_syncs')
    .select('id').order('id', { ascending: false }).limit(1).maybeSingle()
  return error ? null : Number(data?.id ?? 0)
}

/**
 * The preview of the rows. With `datesProof` (the read after the dates are saved), `datesDone` answers for the upload of the proof's
 * token, not for this read's.
 */
export async function previewOriginals(input: { rows: OriginalsRow[]; datesProof?: DatesProof }): Promise<
  { ok: true; data: OriginalsPreview } | { error: string }
> {
  const gateRes = await gateOriginals()
  if (!gateRes.ok) return { error: gateRes.error }
  const rows = readRows(input?.rows)
  if (!rows) return { error: `The sheet could not be checked: it must hold at most ${MAX_ROWS} guard rows, in the expected layout.` }

  try {
    // Read before the plan: a sync that lands while the plan is read counts as newer than this file.
    const seenSync = await latestSync()
    const importId = randomUUID()
    const plan = await previewFromApp(rows)
    const uploadToken = signUpload({ importId, seenSync, rowsHash: hashRows(rows), datesHash: hashDated(plan.dates.toChange) }, gateRes.userId)
    // No date to change: nothing for this upload's originals to wait for.
    const datesDone = input.datesProof ? proveDates(input.datesProof, gateRes.userId)
      : plan.dates.toChange.length ? null : sign(datesDoneParts(importId, gateRes.userId))
    return { ok: true, data: { ...signOffered(plan, importId, gateRes.userId), importId, uploadToken, datesDone } }
  } catch (err) {
    console.error('[doc201 originals] preview read failed', err instanceof Error ? err : undefined)
    Sentry.addBreadcrumb({ category: 'action.rejected', message: 'doc201-originals:preview', level: 'error' })
    return { error: PREVIEW_FAILED }
  }
}

async function recordOne(
  admin: any, item: OriginalsItem, actor: string, today: string, upload: Upload,
): Promise<OriginalsOutcome> {
  // Expired since the preview (past midnight): the preview's own 'expired' rule; the writer does not check it.
  if (item.expiry < today) return 'refused'
  try {
    // A receipt that appeared since the preview (or landed on a lost response) answers 'stale'.
    const { data, error, status } = await admin.rpc('doc201_sheet_original_receive', {
      p_employee_id: item.employeeId,
      p_doc_key: item.docKey,
      p_received_on: item.receivedOn,
      p_note: NOTE,
      p_expected_generation: item.generation,
      p_today: today,
      p_actor: actor,
      p_import_id: upload.importId,
      p_seen_sync: upload.seenSync,
    })
    if (error || status === 0) return 'failed'
    const answer = (data as { status?: string } | null)?.status
    if (answer === 'ok') return 'marked'
    if (answer === 'superseded') return 'superseded'
    return answer === 'stale' ? 'already_or_changed' : 'refused'
  } catch {
    // One item's dropped connection must not lose what the others answered.
    return 'failed'
  }
}

/** `save` for every item, a few at a time; the answers keep the items' order. */
async function inFlight<I, O>(items: I[], save: (item: I) => Promise<O>): Promise<O[]> {
  const outcomes = new Array<O>(items.length)
  let next = 0
  const worker = async () => {
    while (next < items.length) {
      const i = next++
      outcomes[i] = await save(items[i])
    }
  }
  await Promise.all(Array.from({ length: Math.min(IN_FLIGHT, items.length) }, worker))
  return outcomes
}

async function recordDate(
  admin: any, item: SheetDateItem, actor: string, thresholds: number[], upload: Upload,
): Promise<{ outcome: SheetDateOutcome; generation: string | null }> {
  const no = (outcome: SheetDateOutcome) => ({ outcome, generation: null })
  try {
    const { data, error, status } = await admin.rpc('doc201_sheet_date_apply', {
      p_employee_id: item.employeeId,
      p_doc_key: item.docKey,
      p_expected_generation: item.generation,
      p_expected_expiry: item.appExpiry,
      p_sheet_expiry: item.sheetExpiry,
      p_reminded_thresholds: thresholds,
      p_actor: actor,
      p_import_id: upload.importId,
      p_seen_sync: upload.seenSync,
    })
    if (error || status === 0) return no('failed')
    const res = data as { status?: string; generation?: string } | null
    const answer = res?.status ?? ''
    // The version this save made: the only one its original may be marked for.
    if (answer === 'ok') return { outcome: 'changed', generation: res?.generation ?? null }
    if (answer === 'already' || answer === 'stale' || answer === 'superseded') return no(answer)
    return no(DATE_HELD.has(answer) ? 'held' : 'failed')
  } catch {
    // One item's dropped connection must not lose what the others answered.
    return no('failed')
  }
}

/** The new dates, saved before any original. No repaint here: finishOriginalsImport does it once. */
export async function recordSheetDatesChunk(input: {
  uploadToken: string
  items: SheetDateItem[]
}): Promise<
  { ok: true; data: { outcomes: SheetDateOutcome[]; generations: (string | null)[]; versionSignatures: (string | null)[]; settledSignatures: (string | null)[] } } | { error: string }
> {
  const gateRes = await gateOriginals()
  if (!gateRes.ok) return { error: gateRes.error }
  const items = input?.items
  const upload = readUpload(input?.uploadToken, gateRes.userId)
  const valid = Array.isArray(items) && items.length > 0 && items.length <= MAX_CHUNK
    && items.every((i) => !!i && isUuid(i.employeeId) && isDocKey(i.docKey) && (i.generation === null || isUuid(i.generation))
      && dateOrNull(i.appExpiry) && !(i.appExpiry !== null && i.generation === null) && isIsoDate(i.sheetExpiry)
      && !!upload && isSigned(i.signature, dateParts(upload.importId, gateRes.userId, i)))
  if (!upload || !valid) return { error: 'The list to save is not valid — upload the sheet again.' }

  const admin = createAdminClient() as any
  const { data: types, error } = await admin.from('document_types').select('key, reminder_days').in('key', [...ORIGINALS_DOC_KEYS])
  if (error) return { error: 'Could not save the new dates — try again.' }
  const reminderDays = new Map<string, number[] | null>((types ?? []).map((t: any) => [t.key, t.reminder_days]))
  const today = getRequestTodayPHT()
  // The reminder tiers a new date has already crossed are stamped, so a bulk load sends no flood of notices.
  const answers = await inFlight(items, (item) =>
    recordDate(admin, item, gateRes.userId, crossedReminderTiers(item.sheetExpiry, today, reminderDays.get(item.docKey) ?? [60, 30, 7], []),
      upload))
  const outcomes = answers.map((a) => a.outcome)

  const count = (o: SheetDateOutcome) => outcomes.filter((x) => x === o).length
  await logAuditEvent({
    action: 'doc201.sheet_dates.chunk',
    resourceType: 'employee_document_records',
    resourceId: upload.importId,
    metadata: {
      import_id: upload.importId, items: items.length, changed: count('changed'), already: count('already'), held: count('held'),
      stale: count('stale'), superseded: count('superseded'), failed: count('failed'),
    },
  }).catch(() => {})
  return {
    ok: true,
    data: {
      outcomes,
      generations: answers.map((a) => a.generation),
      versionSignatures: answers.map((a, n) => (a.generation ? sign(versionParts(upload.importId, gateRes.userId, items[n], a.generation)) : null)),
      // 'failed' may not have been saved and 'superseded' was not: neither settles the date.
      settledSignatures: outcomes.map((o, n) => (o === 'failed' || o === 'superseded' ? null : sign(settledParts(upload.importId, gateRes.userId, items[n])))),
    },
  }
}

export async function recordOriginalsChunk(input: {
  uploadToken: string
  datesDone: string | null
  items: OriginalsItem[]
}): Promise<{ ok: true; data: { outcomes: OriginalsOutcome[] } } | { error: string }> {
  const gateRes = await gateOriginals()
  if (!gateRes.ok) return { error: gateRes.error }
  const today = getRequestTodayPHT()
  const items = input?.items
  const upload = readUpload(input?.uploadToken, gateRes.userId)
  const valid = Array.isArray(items) && items.length > 0 && items.length <= MAX_CHUNK
    && items.every((i) => !!i && isUuid(i.employeeId) && isDocKey(i.docKey) && isUuid(i.generation) && isIsoDate(i.receivedOn) && i.receivedOn <= today && isIsoDate(i.expiry)
      && !!upload && isSigned(i.signature, originalParts(upload.importId, gateRes.userId, i))
      && isSigned(i.versionSignature, versionParts(upload.importId, gateRes.userId, i, i.generation)))
  // Dates first: no receipt of an upload until every date it offered has a final answer.
  if (!upload || !valid || !isSigned(input?.datesDone, datesDoneParts(upload.importId, gateRes.userId))) {
    return { error: 'The list to save is not valid — upload the sheet again.' }
  }

  const admin = createAdminClient()
  const outcomes = await inFlight(items, (item) => recordOne(admin, item, gateRes.userId, today, upload))

  const count = (o: OriginalsOutcome) => outcomes.filter((x) => x === o).length
  await logAuditEvent({
    action: 'doc201.originals_import.chunk',
    resourceType: 'doc201_hard_copy_receipts',
    resourceId: upload.importId,
    metadata: {
      import_id: upload.importId, items: items.length, marked: count('marked'), already_or_changed: count('already_or_changed'),
      refused: count('refused'), superseded: count('superseded'), failed: count('failed'),
    },
  }).catch(() => {})
  return { ok: true, data: { outcomes } }
}

/**
 * The end of an upload, after the last chunk or when the run stops early (also an upload with nothing to mark): the To check list
 * (#596) is brought up to date from a fresh plan, so a paper just marked counts as agreed. Then one repaint for the whole run
 * (h21), also when the list could not be updated: originals may already be saved. `repainted` tells the card not to refresh again.
 * A sync answering 'moved' wrote nothing (a paper not listed as differing, open line or not, was edited after the plan): plan
 * again, SYNC_CALLS calls in all.
 */
export async function finishOriginalsImport(input: { uploadToken: string; rows: OriginalsRow[] }): Promise<
  { ok: true; data: { listed: number; opened: number; closed: number } } | { error: string; repainted?: true; superseded?: true }
> {
  const gateRes = await gateOriginals()
  if (!gateRes.ok) return { error: gateRes.error }
  const upload = readUpload(input?.uploadToken, gateRes.userId)
  const rows = readRows(input?.rows)
  if (!upload || !rows || hashRows(rows) !== upload.rowsHash) return { error: 'The upload is not valid — upload the sheet again.' }
  const { importId, seenSync } = upload

  let data: { listed: number; opened: number; closed: number } | null = null
  let superseded = false
  try {
    let sync: ReturnType<typeof toSheetCheckSync>
    let answer: { status: 'ok' | 'superseded' | 'moved'; opened: number; updated: number; agreed: number; gone: number }
    let calls = 0
    do {
      sync = toSheetCheckSync(await planFromApp(rows))
      const res = await (createAdminClient() as any).rpc('doc201_sheet_checks_sync', {
        p_import_id: importId, p_rows: sync.rows, p_scope: sync.scope, p_actor: gateRes.userId, p_seen_sync: seenSync,
      })
      if (res.error) throw res.error
      answer = res.data
    } while (answer.status === 'moved' && ++calls < SYNC_CALLS)
    const { status, opened, updated, agreed, gone } = answer
    if (status === 'moved') throw new Error('doc201_sheet_checks_sync: the records kept moving')
    if (status === 'superseded') {
      superseded = true
    } else {
      data = { listed: sync.rows.length, opened, closed: agreed + gone }
      await logAuditEvent({
        action: 'doc201.sheet_checks.sync',
        resourceType: 'doc201_sheet_checks',
        resourceId: importId,
        metadata: { import_id: importId, listed: data.listed, opened, updated, agreed, gone },
      }).catch(() => {})
    }
  } catch (err) {
    console.error('[doc201 originals] to-check sync failed', err instanceof Error ? err : undefined)
    Sentry.addBreadcrumb({ category: 'action.rejected', message: 'doc201-originals:to-check', level: 'error' })
  }
  revalidateDoc201CopyPagesBulk()
  // The card's own page too: its "Last upload" line, in the same repaint.
  revalidatePath('/dashboard/admin/deployment/expiring-files/import')
  if (superseded) return { error: TO_CHECK_SUPERSEDED, repainted: true, superseded: true }
  return data ? { ok: true, data } : { error: TO_CHECK_FAILED, repainted: true }
}

/** One guard's papers for the "Receive originals" screen. Read as the caller (RLS), like the profile's copy card. */
export async function loadReceivePapers(input: { employeeId: string }): Promise<{ ok: true; data: { papers: ReceivePaper[] } } | { error: string }> {
  const gateRes = await gateOriginals()
  if (!gateRes.ok) return { error: gateRes.error }
  const employeeId = input?.employeeId
  if (!isUuid(employeeId)) return { error: 'Guard is required.' }
  try {
    const today = getRequestTodayPHT()
    const rows = await loadCopyStatus(await createClient(), { today, employeeIds: [employeeId], limit: 100, wholeFile: true })
    const submittedAt: Record<string, string | null> = {}
    const submissionIds = rows.map((r) => r.submission_id).filter((x): x is string => !!x)
    if (submissionIds.length) {
      const { data, error } = await (createAdminClient() as any).from('doc201_renewal_submissions').select('id, submitted_at').in('id', submissionIds)
      if (error) throw error
      for (const s of data ?? []) submittedAt[s.id] = s.submitted_at
    }
    return { ok: true, data: { papers: toReceivePapers(rows, submittedAt, today) } }
  } catch (err) {
    console.error('[doc201 originals] papers read failed', err instanceof Error ? err : undefined)
    Sentry.addBreadcrumb({ category: 'action.rejected', message: 'doc201-receive:load', level: 'error' })
    return { error: PAPERS_FAILED }
  }
}

export type HardCopyItem = Pick<RecordHardCopyInput, 'docKey' | 'expectedGeneration' | 'forSubmissionId' | 'expectedReceiptId'>
export type HardCopyItemResult = { docKey: string; error: string | null; uncertain?: true }

/** Several papers of one guard, received the same day: each is recorded on its own, so a refusal does not lose the others. */
export async function recordHardCopies(input: {
  employeeId: string
  receivedOn: string
  note?: string | null
  items: HardCopyItem[]
}): Promise<{ ok: true; data: { results: HardCopyItemResult[] } } | { error: string }> {
  const gateRes = await gateOriginals()
  if (!gateRes.ok) return { error: gateRes.error }
  const { employeeId, receivedOn, note, items } = input ?? {}
  const valid = isUuid(employeeId) && Array.isArray(items) && items.length > 0 && items.length <= MAX_PAPERS
    && items.every((i) => typeof i?.docKey === 'string') && new Set(items.map((i) => i.docKey)).size === items.length
  if (!valid) return { error: 'The list to save is not valid — pick the guard again.' }

  const results: HardCopyItemResult[] = []
  for (const { docKey, expectedGeneration, forSubmissionId, expectedReceiptId } of items) {
    const res = await recordHardCopyAs(gateRes.userId, {
      employeeId, docKey, action: 'received', receivedOn, note, expectedGeneration, forSubmissionId, expectedReceiptId,
    })
    results.push('ok' in res ? { docKey, error: null } : { docKey, error: res.error, ...(res.uncertain ? { uncertain: true as const } : {}) })
  }
  // Once for the whole step (h21); also when a save may have landed without an answer.
  if (results.some((r) => r.error === null || r.uncertain)) revalidateDoc201CopyPages(employeeId)
  return { ok: true, data: { results } }
}
