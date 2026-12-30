'use client'

// The bulk bar, and the words about the last bulk approve or return. Both sit at the bottom of the screen, where the ticking happens.
import { Button } from '@/components/ui/button'
import { SEVEN_DAY_MAX_BULK_CASES } from '@/lib/seven-day/types'
import { TAP_MD } from '@/lib/ui/tap-target'
import { plural, type BulkItem } from './model'
import { unconfirmedText, type BulkOutcome } from './use-bulk-approve'

const SAID = { approve: { done: 'Approved', not: 'not approved' }, return: { done: 'Returned', not: 'not returned' } }

export function BulkBar({ selection, onApprove, onReturn, onClear }: { selection: readonly BulkItem[]; onApprove: () => void; onReturn: () => void; onClear: () => void }) {
  const days = selection.reduce((n, item) => n + item.days.length, 0)
  const tooMany = selection.length > SEVEN_DAY_MAX_BULK_CASES
  return (
    <div role="region" aria-label="Selected cases" className="flex flex-wrap items-center gap-2 rounded-lg border bg-card p-3">
      <p className="w-full text-sm font-medium sm:mr-auto sm:w-auto">{plural(selection.length, 'case')}, {plural(days, 'day')} selected</p>
      <Button type="button" className={`${TAP_MD} flex-1 sm:flex-none`} disabled={tooMany} onClick={onApprove}>
        {tooMany ? `Approve up to ${SEVEN_DAY_MAX_BULK_CASES} at a time` : 'Approve selected'}
      </Button>
      <Button type="button" variant="outline" className={`${TAP_MD} flex-1 sm:flex-none`} disabled={tooMany} onClick={onReturn}>
        {tooMany ? `Return up to ${SEVEN_DAY_MAX_BULK_CASES} at a time` : 'Return selected'}
      </Button>
      <Button type="button" variant="outline" className={TAP_MD} onClick={onClear}>Clear</Button>
    </div>
  )
}

export function BulkOutcomeNotice({ outcome, listed, onDismiss }: {
  outcome: BulkOutcome
  /** The cases still on screen: their refusal is beside them; the others are named here. */
  listed: ReadonlySet<string>
  onDismiss: () => void
}) {
  const gone = outcome.refused.filter((r) => !listed.has(r.caseKey))
  const said = SAID[outcome.action]
  return (
    <div role="status" className="flex flex-wrap items-start gap-2 rounded-lg border bg-info-bg p-3 text-sm text-info-fg">
      <div className="mr-auto min-w-0 space-y-1 break-words">
        {outcome.failure && <p>{outcome.failure}</p>}
        {outcome.done > 0 && <p>{said.done} {plural(outcome.done, 'case')}.</p>}
        {outcome.refused.length > 0 && <p>{outcome.refused.length} {said.not}.</p>}
        {gone.map((r) => <p key={r.caseKey}>{r.guardName}: {r.error}</p>)}
        {outcome.unknown > 0 && <p>{unconfirmedText(outcome.unknown)}</p>}
        {outcome.notTried > 0 && <p>{outcome.notTried} not tried.</p>}
      </div>
      <Button type="button" variant="outline" className={TAP_MD} onClick={onDismiss}>Dismiss</Button>
    </div>
  )
}
