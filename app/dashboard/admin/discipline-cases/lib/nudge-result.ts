// Pure wording for the outcome of a bulk nudge, shared by the workbench toast (CaseExplorer) and the
// dashboard's inline "Nudge all" (StalledNudgeButton), so the two can never disagree about a partial send.
import { NUDGE_BULK_CAP, NUDGE_OVER_CAP_REASON } from './nudge-cap'

export type BulkNudgeSummary = { level: 'success' | 'info' | 'warning'; text: string }

/**
 * Worded from the COMPLETED counts. Ids cut at the cap are not "skipped" for a case reason, so they are
 * named apart ("not sent"): a partial send never reads as complete, and never as a success.
 */
export function summarizeBulkNudge(res: { nudged: string[]; skipped: { iasId: string; reason: string }[] }): BulkNudgeSummary {
  const n = res.nudged.length
  const notSent = res.skipped.filter((x) => x.reason === NUDGE_OVER_CAP_REASON).length
  const skipped = res.skipped.length - notSent
  const cases = `${n} case${n === 1 ? '' : 's'}`
  const why = '(not stalled / on cooldown / already actioned)'
  const detail = [
    skipped ? `${skipped} skipped ${why}` : '',
    notSent ? `${notSent} not sent (at most ${NUDGE_BULK_CAP} cases are nudged at a time)` : '',
  ].filter(Boolean).join('; ')
  if (n === 0) return { level: 'info', text: detail ? `No cases were nudged — ${detail}` : 'No cases were nudged' }
  if (detail) return { level: 'warning', text: `Nudged ${cases} — ${detail}` }
  return { level: 'success', text: `Nudged ${cases}` }
}
