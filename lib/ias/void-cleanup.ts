// lib/ias/void-cleanup.ts — pure: decide how voiding an IAS re-opens its source.
export type IasVoidCleanup =
  | { kind: 'single_post' }            // delete single_post_recon_escalations row (ias_id match)
  | { kind: 'biometric' }              // biometric_violations: ias_id = null, status = 'pending'
  | { kind: 'rbtd'; warn: string }     // unlink guard_movement_reports.rbtd_ias_record_id; warn only
  | { kind: 'none' }

export function planVoidCleanup(rec: {
  source_type: string | null
  parent_movement_id: string | null
}): IasVoidCleanup {
  if (rec.source_type === 'single_post_recon') return { kind: 'single_post' }
  if (rec.source_type === 'biometric_violation') return { kind: 'biometric' }
  if (rec.parent_movement_id) {
    return {
      kind: 'rbtd',
      warn: 'This IAS is linked to a guard movement (RBTD). Voiding unlinks it, but the movement’s status was not changed — review the movement separately.',
    }
  }
  return { kind: 'none' }
}
