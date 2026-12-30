'use server'

// Server actions of the "Originals received" upload (the second card of the 201 import page). The sheet is read in the
// browser; only guard code, name, dates, flags and the documents to verify arrive here. No database function of its own: every receipt goes through
// doc201_record_hard_copy, the writer behind the one-by-one "hard copy received" button, so its lock, generation
// compare-and-swap and date checks all apply.

import * as Sentry from '@sentry/nextjs'
import { revalidatePath } from 'next/cache'
import { requireDocumentEdit } from '@/lib/admin-rbac/document-edit'
import { requireAdminSectionEdit } from '@/lib/admin-rbac/require'
import { gate, rateLimitError } from '@/lib/rate-limit/wrap'
import { createAdminClient } from '@/lib/supabase/admin'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { logAuditEvent } from '@/lib/audit-log'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import { isIsoDate } from '@/lib/store-shifts/date-range'
import { UUID_RE } from '@/lib/doc201/copy-messages'
import { revalidateDoc201CopyPagesBulk } from '@/lib/doc201/revalidate-pages'
import { planOriginals, type OriginalsPlan, type OriginalsToMark } from '@/lib/doc201/originals-plan'
import {
  ORIGINALS_CODE_MAX,
  ORIGINALS_DOC_KEYS,
  ORIGINALS_FLAGS,
  ORIGINALS_NAME_MAX,
  type OriginalsDoc,
  type OriginalsDocKey,
  type OriginalsRow,
} from '@/lib/doc201/originals-sheet'

const MAX_ROWS = 5000
const MAX_CHUNK = 200
const IN_FLIGHT = 8
const NOTE = "From HR's 201 tracker sheet"

const PREVIEW_FAILED = 'Could not check the sheet against the app — try again. Nothing was saved.'

export type OriginalsItem = Pick<OriginalsToMark, 'employeeId' | 'docKey' | 'generation' | 'receivedOn' | 'expiry'>
export type OriginalsOutcome = 'marked' | 'already_or_changed' | 'refused' | 'failed'

/** Document edit rights (the gate of the one-by-one button) AND edit rights on the page's own section. */
async function gateOriginals(): Promise<{ ok: true; userId: string } | { ok: false; error: string }> {
  const documents = await requireDocumentEdit()
  if (!documents.ok) return documents
  const page = await requireAdminSectionEdit('deployment', 'upload received originals')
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

export async function previewOriginals(input: { rows: OriginalsRow[] }): Promise<{ ok: true; data: OriginalsPlan } | { error: string }> {
  const gateRes = await gateOriginals()
  if (!gateRes.ok) return { error: gateRes.error }
  const rows = readRows(input?.rows)
  if (!rows) return { error: `The sheet could not be checked: it must hold at most ${MAX_ROWS} guard rows with originals or expiry notes, in the expected layout.` }

  try {
    const admin = createAdminClient() as any
    // Whole tables filtered by document (no guard id list), paged to the end; any failed page throws.
    const types = await fetchAllRows<any>(() => admin.from('document_types').select('id, key').in('key', [...ORIGINALS_DOC_KEYS]))
    const keyOfType = new Map<string, OriginalsDocKey>(types.map((t) => [t.id, t.key]))
    const [employees, records, receipts] = await Promise.all([
      fetchAllRows<any>(() => admin.from('employees').select('id, guard_code, previous_guard_codes, full_name, status')),
      fetchAllRows<any>(() => admin.from('employee_document_records')
        .select('id, employee_id, document_type_id, expiry_date, issue_date, generation')
        .in('document_type_id', [...keyOfType.keys()])),
      fetchAllRows<any>(() => admin.from('doc201_hard_copy_receipts')
        .select('id, employee_id, doc_key, action, clears_id, for_generation')
        .in('doc_key', [...ORIGINALS_DOC_KEYS])
        .in('action', ['received', 'cleared'])
        .not('for_generation', 'is', null)),
    ])
    const data = planOriginals({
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
    })
    return { ok: true, data }
  } catch (err) {
    console.error('[doc201 originals] preview read failed', err instanceof Error ? err : undefined)
    Sentry.addBreadcrumb({ category: 'action.rejected', message: 'doc201-originals:preview', level: 'error' })
    return { error: PREVIEW_FAILED }
  }
}

async function recordOne(admin: any, item: OriginalsItem, actor: string, today: string): Promise<OriginalsOutcome> {
  // Expired since the preview (past midnight): the preview's own 'expired' rule; the writer does not check it.
  if (item.expiry < today) return 'refused'
  try {
    const { data, error, status } = await admin.rpc('doc201_record_hard_copy', {
      p_employee_id: item.employeeId,
      p_doc_key: item.docKey,
      p_action: 'received',
      p_received_on: item.receivedOn,
      p_note: NOTE,
      p_expected_generation: item.generation,
      // Nothing received yet: a receipt that appeared since the preview (or landed on a lost response) answers 'stale'.
      p_expected_receipt_id: null,
      p_clears_id: null,
      p_actor: actor,
      p_today: today,
      p_for_submission_id: null,
    })
    if (error || status === 0) return 'failed'
    const answer = (data as { status?: string } | null)?.status
    if (answer === 'ok') return 'marked'
    return answer === 'stale' ? 'already_or_changed' : 'refused'
  } catch {
    // One item's dropped connection must not lose what the others answered.
    return 'failed'
  }
}

export async function recordOriginalsChunk(input: {
  importId: string
  items: OriginalsItem[]
}): Promise<{ ok: true; data: { outcomes: OriginalsOutcome[] } } | { error: string }> {
  const gateRes = await gateOriginals()
  if (!gateRes.ok) return { error: gateRes.error }
  const today = getRequestTodayPHT()
  const items = input?.items
  const valid = isUuid(input?.importId) && Array.isArray(items) && items.length > 0 && items.length <= MAX_CHUNK
    && items.every((i) => !!i && isUuid(i.employeeId) && isDocKey(i.docKey) && isUuid(i.generation) && isIsoDate(i.receivedOn) && i.receivedOn <= today && isIsoDate(i.expiry))
  if (!valid) return { error: 'The list to save is not valid — upload the sheet again.' }

  const admin = createAdminClient()
  const outcomes = new Array<OriginalsOutcome>(items.length)
  let next = 0
  const worker = async () => {
    while (next < items.length) {
      const i = next++
      outcomes[i] = await recordOne(admin, items[i], gateRes.userId, today)
    }
  }
  await Promise.all(Array.from({ length: Math.min(IN_FLIGHT, items.length) }, worker))

  const count = (o: OriginalsOutcome) => outcomes.filter((x) => x === o).length
  await logAuditEvent({
    action: 'doc201.originals_import.chunk',
    resourceType: 'doc201_hard_copy_receipts',
    resourceId: input.importId,
    metadata: {
      import_id: input.importId, items: items.length, marked: count('marked'), already_or_changed: count('already_or_changed'),
      refused: count('refused'), failed: count('failed'),
    },
  }).catch(() => {})
  return { ok: true, data: { outcomes } }
}

/** One repaint for the whole run (h21), after the last chunk or when the run stops early. */
export async function finishOriginalsImport(input: { importId: string }): Promise<{ ok: true; data: null } | { error: string }> {
  const gateRes = await gateOriginals()
  if (!gateRes.ok) return { error: gateRes.error }
  if (!isUuid(input?.importId)) return { error: 'The upload is not valid — upload the sheet again.' }
  revalidateDoc201CopyPagesBulk()
  // The card's own page too: its "Last upload" line, in the same repaint.
  revalidatePath('/dashboard/admin/deployment/expiring-files/import')
  return { ok: true, data: null }
}
