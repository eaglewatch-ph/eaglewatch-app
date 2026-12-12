// lib/sa-payroll/bulk-approve.ts
//
// Shared by the SA Payroll queue's bulk Approve: the client drives it as a loop of
// batches, the server action refuses anything bigger. A 'use server' file may only
// export async functions, so the constant lives here (importable from both sides).

/** Most DMCs ONE bulk-approve call will verify + approve. The client sends batches
 *  of this size; `bulkReviewSaPayrollDmcs(..., 'approved')` refuses a larger
 *  resolved set (fail-closed backstop: one rate-gate token and one audit row cover
 *  at most this many approvals, and a single request stays well inside the
 *  serverless time budget). */
export const APPROVE_BATCH = 60

/** Identifies one batch within a client-driven approve run (audit metadata). */
export type ApproveRun = {
  batchIndex: number
  batchCount: number
  runId: string
  /** How the run's selection started ('filter' = "select all matching"). Audit only. */
  selectionMode?: 'ids' | 'filter'
}
