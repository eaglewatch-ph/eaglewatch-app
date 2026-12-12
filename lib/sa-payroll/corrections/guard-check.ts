// lib/sa-payroll/corrections/guard-check.ts  (SERVER-ONLY: reuses the 4a canonical model)
//
// "Would this Edit / retag / Trash create a new timeline anomaly?" answered from the SAME canonical row set
// (loadCanonicalRows) and the SAME engine path (windowLedgers) as the 4a preview, so the verdict the guard acts on is
// exactly the set the window fingerprint then pins under the lock. The hypothetical change is applied ONCE to the union
// of the windows' rows and windowLedgers slices it per window. No I/O here: callers read, this judges.
import 'server-only'
import type { LedgerSettings } from '../duty-ledger'
import type { SaBatchRows } from '../ledger-batch'
import { windowLedgers, type CanonicalContext } from './canonical'
import { wouldCreateAnomaly, type AnomalyVerdict } from './anomaly'
import { hypotheticalRows } from './rules'
import type { GuardChange } from './types'

const NEW_ROW_ID = 'hypothetical-new-row'

/**
 * `ctx.all` must be the canonical rows of every window the change touches (affectedWindows over
 * guardChangeTimestamps). `nowIso` is passed in (no clock read here): it stamps the hypothetical deleted_at AND is the
 * "now" of the on-duty-now exemption (a recent, latest, unpaired Start is not an anomaly).
 */
export function checkGuardedChange(
  ctx: CanonicalContext,
  inputs: { sources: SaBatchRows[]; settings: LedgerSettings },
  change: GuardChange,
  nowIso: string,
): AnomalyVerdict {
  const nowMs = Date.parse(nowIso)
  if (!Number.isFinite(nowMs)) throw new Error('checkGuardedChange: nowIso is not a valid instant')
  const afterRows = hypotheticalRows(ctx.all, change, { newId: NEW_ROW_ID, nowIso })
  return wouldCreateAnomaly(
    { ledgers: windowLedgers(ctx, inputs, ctx.all), rows: ctx.all },
    { ledgers: windowLedgers(ctx, inputs, afterRows), rows: afterRows },
    nowMs,
  )
}
