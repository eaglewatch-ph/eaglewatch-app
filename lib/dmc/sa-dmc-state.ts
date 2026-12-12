// lib/dmc/sa-dmc-state.ts
// Pure state of the Security Assistant DMC print: which buttons a store/period shows, whether a saved record is complete, when an
// open period is due to close, and the storage-path rule. No I/O (the server gate is lib/dmc/sa-dmc-gate.ts).
import { addDaysPHT } from '@/lib/datetime/pht'
import { dailySplit } from './generate'
import { fromDmcSnapshot } from './snapshot'

export type SaDmcDocType = 'payroll' | 'billing'
export type SaDmcClientKey = 'mcdonalds' | 'planet-sports'

/** The URL key -> clients.name, in one place. */
export const SA_DMC_CLIENT_NAMES: Record<SaDmcClientKey, string> = { mcdonalds: 'McDonalds', 'planet-sports': 'Planet Sports' }
export const SA_DMC_TYPES: readonly SaDmcDocType[] = ['payroll', 'billing']

export function isSaDmcClientKey(v: unknown): v is SaDmcClientKey {
  return v === 'mcdonalds' || v === 'planet-sports'
}

export type LiveDoc = {
  id: string
  period_type: string
  client_id: string
  period_start: string
  period_end: string
  pdf_path: string | null
  created_at: string
  prepared_by_name: string | null
}

export type SaDmcAction = 'preview' | 'print-final' | 'reprint'
export type SaDmcButton = {
  type: SaDmcDocType
  actions: SaDmcAction[]
  saved?: { at: string; by: string | null }
  problem?: 'mismatch' | 'bad-path'
}

/** D8's app check: a stored main PDF lives under `<store>/<code>/<type>/unsigned-…pdf`, with no `..` (never a signed scan). */
export function isSaDmcPdfPath(
  path: string | null | undefined,
  args: { detachmentId: string; periodCode: string; type: string },
): boolean {
  if (!path) return false
  return path.startsWith(`${args.detachmentId}/${args.periodCode}/${args.type}/unsigned-`) && path.endsWith('.pdf') && !path.includes('..')
}

/**
 * The buttons for one store and period (payroll first, then billing).
 * open + no doc: preview. open + live doc (a reopened period): reprint + preview. closed + no doc: print final. closed + live doc: reprint.
 * A live doc of another client / other dates, or with a bad path, is a problem: no reprint and no print-final (no URL is ever minted for it).
 */
export function saDmcButtons(input: {
  periodStatus: 'open' | 'closed'
  target: { clientId: string; start: string; end: string; detachmentId: string; periodCode: string }
  liveDocs: readonly LiveDoc[]
}): SaDmcButton[] {
  const { periodStatus, target } = input
  return SA_DMC_TYPES.map((type): SaDmcButton => {
    const doc = input.liveDocs.find((d) => d.period_type === type)
    if (!doc) return { type, actions: [periodStatus === 'closed' ? 'print-final' : 'preview'] }
    if (doc.client_id !== target.clientId || doc.period_start !== target.start || doc.period_end !== target.end) {
      return { type, actions: ['preview'], problem: 'mismatch' }
    }
    if (!isSaDmcPdfPath(doc.pdf_path, { detachmentId: target.detachmentId, periodCode: target.periodCode, type })) {
      return { type, actions: ['preview'], problem: 'bad-path' }
    }
    return {
      type,
      actions: periodStatus === 'open' ? ['reprint', 'preview'] : ['reprint'],
      saved: { at: doc.created_at, by: doc.prepared_by_name },
    }
  })
}

/**
 * D6: a saved record is complete when its snapshot reads back, its line-item count equals the snapshot's guards (0 = 0 is a genuinely empty
 * chart), and (payroll) a day beyond 12 h has a compatible live supplement. The SA page never repairs a record it did not make.
 */
export function saDmcRecordComplete(input: {
  type: SaDmcDocType
  renderProps: unknown
  lineItemCount: number
  hasCompatibleSupplement: boolean
}): boolean {
  const props = fromDmcSnapshot(input.renderProps)
  if (!props) return false
  if (input.lineItemCount !== props.guards.length) return false
  if (input.type === 'payroll') {
    const needsSupplement = props.guards.some((g) => Object.values(g.byDate ?? {}).some((v) => typeof v === 'number' && dailySplit(v).beyond > 0))
    if (needsSupplement && !input.hasCompatibleSupplement) return false
  }
  return true
}

/**
 * The PHT date an OPEN period is first closed by the nightly run: end + grace + 1 (selectDuePeriods). null when the switch is off or unreadable,
 * or the global grace read failed (the run closes nothing then, even with a batch override).
 */
export function autoCloseDuePHT(input: {
  endDate: string
  batchGraceOverride: number | null
  defaultDays: number | null
  enabled: boolean | null
}): string | null {
  if (!input.enabled || input.defaultDays == null) return null
  const grace = input.batchGraceOverride ?? input.defaultDays
  return addDaysPHT(input.endDate, grace + 1)
}
