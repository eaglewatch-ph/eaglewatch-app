import type { BulkSelection, BulkResult } from '@/components/admin/queue-page/bulk-selection'
import { DEFAULT_BULK_CONFIRM_THRESHOLD } from '@/components/admin/queue-page/bulk-selection'
import type { DetachmentStatus } from '@/types/master-lists'

/**
 * The Detachments bulk "→ status" buttons' decision glue (extracted from DetachmentsClient so it can be tested):
 * does this click open StatusBulkDialog (confirmation + the termination-date / mistake-or-reopened question), or is
 * there nothing to ask and it applies at once?
 *
 *  - → Terminated ALWAYS opens the dialog (it needs the termination date).
 *  - filter mode ALWAYS opens it (the dialog replaces the shell's filter confirm; the count is a live recount).
 *  - a selection holding dated terminated stores opens it (the mistake/reopened question).
 *  - a clean, small ids-mode selection applies directly.
 *  - if the dated-store check itself fails we refuse rather than guess (a wrong guess would skip the question).
 */
export type StatusBulkDecision =
  | { kind: 'done'; result: BulkResult }
  | { kind: 'dialog'; datedCount: number }

export type StatusBulkDeps = {
  countDatedTerminated: (selection: BulkSelection) => Promise<number>
  applyBulk: (target: DetachmentStatus, selection: BulkSelection) => Promise<BulkResult>
}

export const STATUS_CHECK_FAILED = 'Could not check the selection. Try again.'

export async function decideStatusBulk(
  target: DetachmentStatus,
  selection: BulkSelection,
  /** the count the user perceives as selected (picked ids, or matching minus excluded). */
  count: number,
  deps: StatusBulkDeps,
): Promise<StatusBulkDecision> {
  if (target === 'terminated') return { kind: 'dialog', datedCount: 0 }
  let dated: number
  try {
    dated = await deps.countDatedTerminated(selection)
  } catch {
    return { kind: 'done', result: { ok: false, error: STATUS_CHECK_FAILED } }
  }
  if (dated === 0 && count <= DEFAULT_BULK_CONFIRM_THRESHOLD && selection.mode === 'ids') {
    return { kind: 'done', result: await deps.applyBulk(target, selection) }
  }
  return { kind: 'dialog', datedCount: dated }
}
