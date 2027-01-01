'use server'

// Server actions of the "To check" list (#596): the open lines of doc201_sheet_checks and the two decisions on one of them.
// Both writes are database functions (20270326100000): accept does the record write, the tracker-date mark and the close together.

import * as Sentry from '@sentry/nextjs'
import { requireAdmin } from '@/lib/auth'
import { canEditSection, canViewSection, getAdminAccess } from '@/lib/admin-rbac/access'
import { requireDocumentEdit } from '@/lib/admin-rbac/document-edit'
import { requireAdminSectionEdit } from '@/lib/admin-rbac/require'
import { gate, rateLimitError } from '@/lib/rate-limit/wrap'
import { createAdminClient } from '@/lib/supabase/admin'
import { selectAllInChunks } from '@/lib/supabase/chunked-in'
import { writeFailure } from '@/lib/supabase/action-failure'
import { fetchAllRows } from '@/lib/dashboard/fetch-all-rows'
import { logAuditEvent } from '@/lib/audit-log'
import { EMPLOYEE_INACTIVE_STATUSES } from '@/lib/employee-statuses'
import { isIsoDate } from '@/lib/store-shifts/date-range'
import { maybeDoneText } from '@/lib/ui/failure-text'
import { UUID_RE } from '@/lib/doc201/copy-messages'
import { DOC201_DOC_SHORT_LABELS, type Doc201DocKey } from '@/lib/doc201/expiry'
import { revalidateDoc201CopyPages } from '@/lib/doc201/revalidate-pages'
import { latestApprovedExpiry } from '@/lib/doc201/renewal'
import { isSettled, isSheetCheckReason, offersSheetDate, type SheetCheckReason } from '@/lib/doc201/sheet-checks'

export interface SheetCheckItem {
  id: number
  guardName: string
  guardCode: string | null
  docLabel: string
  reason: SheetCheckReason
  sheetExpiry: string | null
  /** The record's expiry now, not the one at upload. */
  appExpiry: string | null
  /** The record's version, set only where "the sheet is right" can be chosen. */
  generation: string | null
  waitingForHr: boolean
  /** The app's date is the one HR approved for a renewal. */
  fromApprovedRenewal: boolean
}

const LOAD_FAILED = 'Could not load the list of papers to check — try again.'
const SAVE_REFUSED = 'Could not save — try again.'
const INVALID = 'That line is not valid — reload and try again.'
/** The answers of the two database functions that wrote nothing. */
const ANSWERS: Record<string, string> = {
  stale: 'This document changed in the app since the list was loaded, so nothing was saved. Check the dates again.',
  closed: 'This line was already settled, so nothing was saved.',
  sheet_moved: 'A newer upload changed the sheet date of this line, so nothing was saved. Check the dates again.',
  not_allowed: "The sheet's date cannot be used for this line, so nothing was saved. Ask HR to correct the sheet.",
}
const LEFT = new Set<string>(EMPLOYEE_INACTIVE_STATUSES)

export async function loadSheetChecks(): Promise<{ ok: true; data: { items: SheetCheckItem[]; canEdit: boolean } } | { error: string }> {
  await requireAdmin()
  const access = await getAdminAccess()
  if (!canViewSection(access, 'deployment')) return { error: 'You do not have access to this list.' }
  // Document edit (Deployment OR HR) AND Deployment edit, the writes' gate, comes to Deployment edit.
  const canEdit = canEditSection(access, 'deployment')

  try {
    const admin = createAdminClient() as any
    const lines = await fetchAllRows<any>(() => admin.from('doc201_sheet_checks')
      .select('id, employee_id, document_type_id, doc_key, reason, sheet_expiry, app_expiry, decision')
      .is('closed_at', null))
    const employeeIds = [...new Set(lines.map((l) => l.employee_id as string))]
    const typeIds = [...new Set(lines.map((l) => l.document_type_id as string))]
    const [employees, records, approved] = await Promise.all([
      selectAllInChunks<any>(employeeIds, (chunk) => admin.from('employees').select('id, guard_code, full_name, status').in('id', chunk)),
      selectAllInChunks<any>(employeeIds, (chunk) => admin.from('employee_document_records')
        .select('id, employee_id, document_type_id, expiry_date, issue_date, generation').in('employee_id', chunk).in('document_type_id', typeIds)),
      selectAllInChunks<any>(employeeIds, (chunk) => admin.from('doc201_renewal_submissions')
        .select('id, employee_id, document_type_id, proposed_expiry, approved_expiry, decided_at').eq('status', 'approved').in('employee_id', chunk).in('document_type_id', typeIds)),
    ])

    const key = (r: any) => `${r.employee_id}:${r.document_type_id}`
    const employeeById = new Map(employees.map((e) => [e.id as string, e]))
    const recordByKey = new Map(records.map((r) => [key(r), r]))
    const approvedByKey = latestApprovedExpiry(approved)

    const items: SheetCheckItem[] = []
    for (const line of lines) {
      const employee = employeeById.get(line.employee_id)
      if (!employee || LEFT.has(employee.status) || !isSheetCheckReason(line.reason)) continue
      const record = recordByKey.get(key(line))
      const appExpiry: string | null = record?.expiry_date ?? null
      const sheetExpiry: string | null = line.sheet_expiry ?? null
      if (isSettled({ reason: line.reason, sheetExpiry }, appExpiry)) continue
      // The sheet's date keeps the issue date, so it must fall after it (the database refuses it otherwise).
      const usable = !!sheetExpiry && !(record?.issue_date && sheetExpiry <= record.issue_date)
      items.push({
        id: Number(line.id),
        guardName: employee.full_name ?? 'Unnamed guard',
        guardCode: employee.guard_code ?? null,
        docLabel: DOC201_DOC_SHORT_LABELS[line.doc_key as Doc201DocKey] ?? line.doc_key,
        reason: line.reason,
        sheetExpiry,
        appExpiry,
        generation: offersSheetDate(line.reason) && usable ? (record?.generation ?? null) : null,
        // "The app is right" was said about one app date: another one asks again.
        waitingForHr: line.decision === 'app_right' && (line.app_expiry ?? null) === appExpiry,
        fromApprovedRenewal: appExpiry !== null && approvedByKey.get(key(line)) === appExpiry,
      })
    }
    items.sort((a, b) => a.guardName.localeCompare(b.guardName) || a.docLabel.localeCompare(b.docLabel) || a.id - b.id)
    return { ok: true, data: { items, canEdit } }
  } catch (err) {
    console.error('[doc201 sheet checks] list read failed', err instanceof Error ? err : undefined)
    Sentry.addBreadcrumb({ category: 'action.rejected', message: 'doc201-sheet-checks:load', level: 'error' })
    return { error: LOAD_FAILED }
  }
}

/** How many lines loadSheetChecks would list, counted in the database (#667): for the tab label on the other tabs. */
export async function loadSheetChecksCount(): Promise<{ ok: true; data: number } | { error: string }> {
  await requireAdmin()
  const access = await getAdminAccess()
  if (!canViewSection(access, 'deployment')) return { error: 'You do not have access to this list.' }

  try {
    const { data, error } = await (createAdminClient() as any).rpc('doc201_sheet_checks_open_count', { p_left_statuses: [...EMPLOYEE_INACTIVE_STATUSES] })
    if (error) throw error
    if (typeof data !== 'number') throw new Error('no number')
    return { ok: true, data }
  } catch (err) {
    console.error('[doc201 sheet checks] count read failed', err instanceof Error ? err : undefined)
    Sentry.addBreadcrumb({ category: 'action.rejected', message: 'doc201-sheet-checks:count', level: 'error' })
    return { error: LOAD_FAILED }
  }
}

/** The gate of the originals upload: document edit rights AND edit rights on the page's own section. */
async function gateSheetChecks(): Promise<{ ok: true; userId: string } | { ok: false; error: string }> {
  const documents = await requireDocumentEdit()
  if (!documents.ok) return documents
  const page = await requireAdminSectionEdit('deployment', 'settle tracker sheet differences')
  if (!page.ok) return { ok: false, error: page.error }
  const userId = documents.userId
  const limit = await gate('default_server_action', `user:${userId}`, { userId, resourceType: 'doc201_sheet_checks' })
  if (!limit.allowed) return { ok: false, error: rateLimitError(limit, 'default_server_action').message }
  return { ok: true, userId }
}

const isCheckId = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) > 0

async function readLine(admin: any, checkId: number): Promise<{ employeeId: string } | { error: string }> {
  const { data, error } = await admin.from('doc201_sheet_checks').select('employee_id, closed_at').eq('id', checkId).maybeSingle()
  if (error) return { error: SAVE_REFUSED }
  if (!data || data.closed_at) return { error: ANSWERS.closed }
  return { employeeId: data.employee_id }
}

/** One decision: the database function, then (only when it wrote) the audit entry and one repaint. */
async function decide(
  admin: any, fn: string, args: Record<string, unknown>, line: { checkId: number; employeeId: string }, action: string,
): Promise<{ ok: true; data: null } | { error: string }> {
  const { data, error, status } = await admin.rpc(fn, args)
  if (error) return { error: writeFailure(error, status, { verb: 'Save', done: 'saved', refused: SAVE_REFUSED }).error }
  const answer = (data as { status?: string } | null)?.status
  if (answer !== 'ok') return { error: (answer && ANSWERS[answer]) || maybeDoneText('Save', 'saved') }
  await logAuditEvent({
    action, resourceType: 'doc201_sheet_checks', resourceId: String(line.checkId), metadata: { employee_id: line.employeeId },
  }).catch(() => {})
  revalidateDoc201CopyPages(line.employeeId)
  return { ok: true, data: null }
}

/** "The sheet is right": the sheet's expiry replaces the app's. `generation` and `sheetExpiry` are what the person was shown. */
export async function acceptSheetDate(input: { checkId: number; generation: string; sheetExpiry: string }): Promise<{ ok: true; data: null } | { error: string }> {
  const gateRes = await gateSheetChecks()
  if (!gateRes.ok) return { error: gateRes.error }
  if (!isCheckId(input?.checkId) || typeof input.generation !== 'string' || !UUID_RE.test(input.generation) || !isIsoDate(input.sheetExpiry)) {
    return { error: INVALID }
  }
  const admin = createAdminClient() as any
  const line = await readLine(admin, input.checkId)
  if ('error' in line) return line
  return decide(
    admin, 'doc201_sheet_check_accept',
    { p_check_id: input.checkId, p_expected_generation: input.generation, p_expected_sheet_expiry: input.sheetExpiry, p_actor: gateRes.userId },
    { checkId: input.checkId, employeeId: line.employeeId }, 'doc201.sheet_check.accept',
  )
}

const isDateOrNull = (v: unknown): v is string | null => v === null || (typeof v === 'string' && isIsoDate(v))

/** "The app is right": the line stays listed as waiting for HR to correct the sheet. The two dates are what the person was shown. */
export async function keepAppDate(input: { checkId: number; sheetExpiry: string | null; appExpiry: string | null }): Promise<
  { ok: true; data: null } | { error: string }
> {
  const gateRes = await gateSheetChecks()
  if (!gateRes.ok) return { error: gateRes.error }
  if (!isCheckId(input?.checkId) || !isDateOrNull(input.sheetExpiry) || !isDateOrNull(input.appExpiry)) return { error: INVALID }
  const admin = createAdminClient() as any
  const line = await readLine(admin, input.checkId)
  if ('error' in line) return line
  return decide(
    admin, 'doc201_sheet_check_keep_app',
    { p_check_id: input.checkId, p_expected_sheet_expiry: input.sheetExpiry, p_expected_app_expiry: input.appExpiry, p_actor: gateRes.userId },
    { checkId: input.checkId, employeeId: line.employeeId }, 'doc201.sheet_check.keep_app',
  )
}
