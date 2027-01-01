// The IDOF line write shared by idofs/actions.ts and createDetachment. NOT a 'use server' module on purpose: an export from one
// is a public endpoint, and saveIdofViaRpc trusts its caller to have run the gate.
import 'server-only'
import { after } from 'next/server'
import { retiredRefMessage } from '@/lib/storage/retired-ref-error'
import { createAdminClient } from '@/lib/supabase/admin'

// Fixed text for a failed IDOF write: the raw DB message can carry constraint
// names and column data, so it is logged (allowlisted ids + the Error), never returned.
const IDOF_SAVE_FAILED = "Couldn't save this IDOF. Please try again."
/** `saved`: only a save from the View window answers with it (every other successful save redirects). */
export type IdofSaveResult = { error?: string; field?: string; ask?: boolean; saved?: { storeClosedOn?: string } }

// The write goes through the service-role RPC save_idof_entry (migration 20261122100000; an edit passes `expectLine` and goes through its
// wrapper save_idof_entry_if_unchanged, 20270415100300): it takes the detachment-row lock first, decides
// on FRESH state whether the "close this store automatically?" answer is required, and stamps who answered. Callers have already passed
// requireAdmin() + requireAdminSectionEdit('clients') (ACTIVE admin, clients classification can edit) and every pre-check of their own; the RPC is
// unreachable by session roles. The old session-client writes were also stopped by is_active_user() in RLS; the service role bypasses that, so
// the active-admin check lives in the gate (requireSectionEdit alone lets an inactive profile through as a non-admin).
const ANSWER_REQUIRED = 'This is the store’s last line. Choose whether to close the store automatically when it ends, then save again.'
export const IDOF_STALE = 'This line was changed by someone else while you were editing. Reload the page and try again.'
export type RpcSaved = { id: string; storeStatus: string | null; storeEndDate: string | null }

export async function saveIdofViaRpc(args: {
  op: 'insert' | 'update'
  detachmentId: string
  idofId: string | null
  /** The verified acting admin (the gate's access.userId): stamped as auto_close_answered_by / accounting_informed_by by the RPC. */
  actorId: string | null | undefined
  payload: Record<string, unknown>
  answer: 'yes' | 'no' | null
  expectSynthetic: boolean | null
  /** An update's line as the action read and compared it: the RPC compares it again under its locks and answers stale. */
  expectLine?: { hours_per_day: number | string | null; start_date: string | null; end_date: string | null }
}): Promise<RpcSaved | IdofSaveResult> {
  // A NULL actor would commit the save with no 'answered by' / 'sent to Accounting by' stamp: refuse instead of writing blank.
  if (!args.actorId) return { error: 'Not signed in' }
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  const { detachment_id: _omit, ...row } = args.payload
  void _omit
  // authz-ok: requireAdmin() + requireAdminSectionEdit('clients') ran in the calling action; this RPC is service_role-only.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const admin = createAdminClient() as any
  const params = {
    p_detachment_id: args.detachmentId, p_id: args.idofId, p_row: row,
    p_answer: args.answer, p_actor: args.actorId, p_expect_synthetic: args.expectSynthetic,
  }
  const { data, error } = args.expectLine
    ? await admin.rpc('save_idof_entry_if_unchanged', { ...params, p_expect: args.expectLine })
    : await admin.rpc('save_idof_entry', { p_op: args.op, ...params })
  if (error) {
    console.error('[idof-save] rpc failed', { detachmentId: args.detachmentId, op: args.op, code: error.code, error })
    return { error: retiredRefMessage(error) ?? IDOF_SAVE_FAILED }
  }
  const r = (Array.isArray(data) ? data[0] : null) as { outcome?: string; id?: string; store_status?: string | null; store_end_date?: string | null } | null
  switch (r?.outcome) {
    case 'saved':
      return { id: r.id as string, storeStatus: r.store_status ?? null, storeEndDate: r.store_end_date ?? null }
    case 'answer_required':
      return { error: ANSWER_REQUIRED, field: 'auto_close_when_ended', ask: true }
    case 'report_owned':
      return { error: 'This entry is owned by an approved augmentation report. Edit it from the report queue instead.' }
    case 'stale':
      return { error: IDOF_STALE }
    case 'not_found':
      return { error: 'This IDOF line no longer exists. Go back to the store and check its lines.' }
    default:
      console.error('[idof-save] rpc returned no outcome', { detachmentId: args.detachmentId, op: args.op })
      return { error: IDOF_SAVE_FAILED }
  }
}

// Post-write side effects for a headcount-affecting IDOF mutation: the
// tier-crossing re-computation (a SECOND full allowance pass — 6 more queries)
// and, on create/update, the accounting notice, which is a real Resend send
// plus its send-log row and two stamp updates. None of it changes what the user
// sees on the page they land on, but awaiting it put ~10 sequential round trips
// and an external API call inside every save — the write itself lands in well
// under a second. after() runs the block once the response has flushed
// (reliable on Vercel; a bare dangling promise can be dropped), so the Save
// button releases as soon as the ledger row is written.
//
// The `before` snapshot deliberately stays in the critical path — it has to be
// read before the mutation to be a "before".
//
// Both helpers already swallow their own errors; the catch here is belt-and-
// braces so nothing can surface as an unhandled rejection in the background task.
export function afterIdofWrite(fn: () => Promise<void>): void {
  after(async () => {
    try { await fn() } catch (e) { console.error('[idof after-write] failed:', e) }
  })
}
