// app/dashboard/admin/deployment/guard-movement/tracker/mark-returned.ts
//
// PURE helpers for the "Mark returned (Assignment Order)" bulk action.
// No React / Supabase / Next.js imports — fully unit-testable.

/** The subset of data needed to file a "return" AO for one guard. */
export type MarkReturnTarget = {
  guardId: string
  guardName: string
  guardCode: string
  detachmentId: string
  detachmentName: string
}

/**
 * Build the AO payload object for a single guard's "mark returned" filing.
 * The caller is responsible for converting this to a FormData before
 * passing it to submitMovement.
 *
 * @param t       Target guard + detachment
 * @param today   YYYY-MM-DD date string (PHT) — pass todayPHT() at call time
 */
export function buildMarkReturnedPayload(
  t: MarkReturnTarget,
  today: string,
): {
  movementType: 'assignment_order'
  guardId: string
  detachmentId: string
  effectiveDate: string
} {
  return {
    movementType: 'assignment_order',
    guardId: t.guardId,
    detachmentId: t.detachmentId,
    effectiveDate: today,
  }
}

/**
 * Partition targets into:
 * - `fileable`:  guards with a detachmentId — can receive an AO.
 * - `skipped`:   guards with an empty detachmentId — no detachment on record,
 *                cannot file an AO without one.
 */
export function partitionMarkReturnTargets(targets: MarkReturnTarget[]): {
  fileable: MarkReturnTarget[]
  skipped: MarkReturnTarget[]
} {
  const fileable: MarkReturnTarget[] = []
  const skipped: MarkReturnTarget[] = []
  for (const t of targets) {
    if (t.detachmentId) {
      fileable.push(t)
    } else {
      skipped.push(t)
    }
  }
  return { fileable, skipped }
}

/** Per-guard result from bulkMarkReturned — mirrors the action's return shape. */
export type MarkReturnGuardResult = {
  guardId: string
  ok: boolean
  error?: string
  /** The expired-licence duty block refused this guard AND the caller may override it (a Deployment editor): the dialog offers ONE reason
   *  box for these guards and files them again with it. */
  licenceCanOverride?: true
}

/**
 * Summarize the per-guard results array into human-readable counts + the first
 * error message (for the result toast).
 */
export function summarizeMarkReturned(results: MarkReturnGuardResult[]): {
  succeeded: number
  failed: number
  firstError: string | null
} {
  let succeeded = 0
  let failed = 0
  let firstError: string | null = null
  for (const r of results) {
    if (r.ok) {
      succeeded++
    } else {
      failed++
      if (firstError === null) firstError = r.error ?? 'Unknown error'
    }
  }
  return { succeeded, failed, firstError }
}
