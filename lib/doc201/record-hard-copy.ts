// lib/doc201/record-hard-copy.ts
// ONE paper's hard-copy receipt (or its undo): the checks, the database writer, its answers as fixed sentences and the audit
// entry. Shared by recordHardCopy (one paper) and recordHardCopies (a guard's papers in one step) so both behave the same.
// NOT a server action: the caller has authorized `userId`, rate-limited, and revalidates afterwards (h21).

import * as Sentry from '@sentry/nextjs'
import { createAdminClient } from '@/lib/supabase/admin'
import { logAuditEvent } from '@/lib/audit-log'
import { writeFailure } from '@/lib/supabase/action-failure'
import { getRequestTodayPHT } from '@/lib/datetime/request-now'
import { STALE_DOCUMENT_ERROR, UUID_RE } from '@/lib/doc201/copy-messages'
import type { RecordHardCopyInput, RecordHardCopyResult } from '@/lib/doc201/copy-actions'

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/
const DOC_KEY = /^[a-z0-9_]{1,60}$/
const NOTE_MAX = 200

/** Fixed user sentences for the writer's `invalid` reasons (never the raw reason text). */
function invalidMessage(reason: unknown): string {
  switch (reason) {
    case 'received_on_future': return 'The received date cannot be in the future.'
    case 'received_before_issue_date': return "The received date is before the document's issue date."
    case 'note_too_long': return `The note is longer than ${NOTE_MAX} characters.`
    default: return 'Could not record the hard copy — check the details and try again.'
  }
}

export async function recordHardCopyAs(userId: string, input: RecordHardCopyInput): Promise<RecordHardCopyResult> {
  const invalid = (error: string): RecordHardCopyResult => ({ error })
  if (!input.employeeId || !UUID_RE.test(input.employeeId)) return invalid('Guard is required.')
  if (typeof input.docKey !== 'string' || !DOC_KEY.test(input.docKey) || input.docKey === 'security_license') return invalid('Pick a document.')
  if (input.action !== 'received' && input.action !== 'cleared') return invalid('Unknown action.')
  const lanes = Number(typeof input.expectedGeneration === 'string') + Number(typeof input.forSubmissionId === 'string')
  if (lanes !== 1) return invalid('Could not tell which document this is for — reload and try again.')
  if (input.expectedGeneration !== undefined && !UUID_RE.test(input.expectedGeneration)) return invalid('The document version is not valid — reload and try again.')
  if (input.forSubmissionId !== undefined && !UUID_RE.test(input.forSubmissionId)) return invalid('The renewal is not valid — reload and try again.')
  if (input.expectedReceiptId !== null && !Number.isSafeInteger(input.expectedReceiptId)) return invalid('The receipt is not valid — reload and try again.')

  const today = getRequestTodayPHT()
  const note = typeof input.note === 'string' ? input.note.trim() : ''
  if (note.length > NOTE_MAX) return invalid(invalidMessage('note_too_long'))
  let clearsId: number | null = null
  if (input.action === 'received') {
    if (typeof input.receivedOn !== 'string' || !ISO_DATE.test(input.receivedOn)) return invalid('Enter the date the hard copy was received.')
    if (input.receivedOn > today) return invalid(invalidMessage('received_on_future'))
  } else {
    clearsId = input.clearsReceiptId ?? null
    if (clearsId === null || !Number.isSafeInteger(clearsId)) return invalid('Pick the receipt to undo.')
  }

  try {
    const admin = createAdminClient()
    const { data, error, status } = await (admin as any).rpc('doc201_record_hard_copy', {
      p_employee_id: input.employeeId,
      p_doc_key: input.docKey,
      p_action: input.action,
      p_received_on: input.action === 'received' ? input.receivedOn : null,
      p_note: note || null,
      p_expected_generation: input.expectedGeneration ?? null,
      p_expected_receipt_id: input.expectedReceiptId,
      p_clears_id: clearsId,
      p_actor: userId,
      p_today: today,
      p_for_submission_id: input.forSubmissionId ?? null,
    })
    if (error) {
      const f = writeFailure(error, status, { verb: 'Record', done: 'recorded', refused: 'Could not record the hard copy — try again.' })
      return { error: f.error, ...(f.uncertain ? { uncertain: true as const } : {}) }
    }
    const res = (data ?? {}) as { status?: string; receipt_id?: number | string | null; already?: boolean; reason?: string }
    switch (res.status) {
      case 'ok': {
        void logAuditEvent({
          action: input.action === 'received' ? 'doc201.hard_copy.received' : 'doc201.hard_copy.cleared',
          resourceType: 'doc201_hard_copy_receipts', resourceId: res.receipt_id != null ? String(res.receipt_id) : undefined,
          metadata: { employee_id: input.employeeId, doc_key: input.docKey, lane: input.forSubmissionId ? 'pending' : 'current' },
        }).catch(() => {})
        return { ok: true, data: { receiptId: res.receipt_id != null ? Number(res.receipt_id) : null, ...(res.already ? { already: true as const } : {}) } }
      }
      case 'stale': return { error: STALE_DOCUMENT_ERROR, stale: true }
      case 'not_pending': return { error: 'That renewal is no longer pending — refreshed', stale: true }
      case 'no_document': return { error: 'This guard has no current document of that type.' }
      case 'invalid': return { error: invalidMessage(res.reason) }
      default: return { error: 'Could not record the hard copy — try again.' }
    }
  } catch (err) {
    if (err instanceof Error && err.message === 'NEXT_REDIRECT') throw err
    if (typeof err === 'object' && err !== null && (err as { digest?: unknown }).digest?.toString().startsWith('NEXT_REDIRECT')) throw err
    Sentry.addBreadcrumb({ category: 'action.rejected', message: 'doc201:record-hard-copy', level: 'error' })
    return { error: 'Could not record the hard copy — try again. It may already be recorded.', uncertain: true }
  }
}
