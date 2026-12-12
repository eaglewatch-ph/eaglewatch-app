// Every FK column into employees, classified, lives in placeholder-history-inventory.json (data, so the
// catalog check scripts/check-placeholder-history.mjs can read the same list the app uses). See its
// $comment for the rules and the stated limit.
//
// `seenBy` is RLS documentation only: the claim RPC (dmc_claim_free_text_placeholder) reads every history
// table as the service role, so no caller's RLS can hide a row from the "has this placeholder any history?"
// question.
import inventory from './placeholder-history-inventory.json'

// `seenBy` is documentation only (see the header): nothing at runtime reads it. The only reader is
// scripts/lib/placeholder-history-invariant.mjs, which checks each entry names one of these values.
export type HistoryReaders = 'staff' | 'supervisor' | 'admin' | 'service'
export type HistoryCheck = { table: string; column: string; seenBy: HistoryReaders }
export type SkippedFk = { table: string; column: string; reason: keyof typeof inventory.reasonCodes }

export const GUARD_HISTORY_CHECKS: readonly HistoryCheck[] = inventory.checked as HistoryCheck[]
export const SKIPPED_GUARD_FKS: readonly SkippedFk[] = inventory.skipped as SkippedFk[]

/** The inventory as the RPC's p_history argument: 'table.column'. */
export const GUARD_HISTORY_PAIRS: readonly string[] = GUARD_HISTORY_CHECKS.map((c) => `${c.table}.${c.column}`)
