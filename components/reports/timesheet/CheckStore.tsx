'use client'

// One store's check: "Mark checked" on a ready store; on a checked one who checked and when, what changed since, and "Open again".
import { useState } from 'react'
import { checkStores, openAgain } from '@/app/dashboard/reports/securityassistant/mcdonalds/daily-time-record/write-actions'
import ConfirmActionDialog from '@/components/ConfirmActionDialog'
import { PhtDateTime } from '@/components/datetime/PhtDateTime'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import type { FullView } from '@/lib/timesheet/view'
import { TAP_ALWAYS } from '@/lib/ui/tap-target'
import { PressError, usePress, type Paint } from './press'
import { listedItems } from './ToSettle'

const days = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`

/** What the view can tell about why a checked store reads Look again. */
function changes(view: FullView): string[] {
  const again = view.items.filter((i) => i.kind === 'look_again').length
  const unsaved = view.lines
    .flatMap((l) => l.days)
    .filter((d) => d.mark !== 'blank' && d.mark !== 'coming' && d.version == null).length
  const out = [
    again ? `${days(again, 'day reads', 'days read')} differently from what was checked.` : null,
    unsaved ? `${days(unsaved, 'day was', 'days were')} not part of the check: a guard or a date was added.` : null,
  ].filter((x): x is string => !!x)
  // No day reads differently and none is new: the order or a guard's dates on the list changed.
  if (!out.length) {
    out.push(listedItems(view).length ? 'What no longer matches is listed under To settle.'
      : view.items.length ? 'A question of this store still waits for an answer.'
      : "The store's order or its guard list changed since it was checked.")
  }
  return out
}

export default function CheckStore({ view, onStore }: { view: FullView; onStore: Paint }) {
  const press = usePress(onStore)
  const [refused, setRefused] = useState<string | null>(null)
  const [asking, setAsking] = useState(false)
  const [reason, setReason] = useState('')
  /** The lines a check went through for: no second press until the store has been read again. */
  const [sent, setSent] = useState<FullView['lines'] | null>(null)
  const checked = view.period?.status === 'checked'
  if (!view.canWrite || (!checked && view.status !== 'ready' && !refused && !press.error)) return null

  const check = () => {
    setRefused(null)
    void press.run('check', () => checkStores([{ id: view.id, print: view.print }], view.halfStart), (data) => {
      const error = data.results[0]?.error ?? null
      setRefused(error)
      if (!error) setSent(view.lines)
    })
  }
  const reopen = () => {
    const at = view.period?.at
    if (!at) return
    setAsking(false)
    const send = async () => {
      const answer = await openAgain(view.id, view.halfStart, at, reason.trim())
      // Turned down: what is on screen may be old, so the store is read again.
      if ('error' in answer) onStore(null)
      return answer
    }
    void press.run('open-again', send, () => setReason(''))
  }

  return (
    <div className="space-y-2">
      {checked && (
        <>
          <p className="break-words text-sm">
            Checked{view.period?.by ? ` by ${view.period.by}` : ''}
            {view.period?.at && <> on <PhtDateTime value={view.period.at} preset="medium" /></>}.
          </p>
          {view.status === 'look_again' && (
            <div className="space-y-1 break-words text-sm">
              {changes(view).map((line) => <p key={line}>{line}</p>)}
              <p>To change anything else, open the store again and check it once more.</p>
            </div>
          )}
          <Button type="button" variant="outline" className={TAP_ALWAYS} disabled={press.busy} onClick={() => setAsking(true)}>
            {press.busy ? 'Opening…' : 'Open again'}
          </Button>
        </>
      )}
      {!checked && view.status === 'ready' && (
        <Button type="button" variant="outline" className={TAP_ALWAYS} disabled={press.busy || sent === view.lines} onClick={check}>
          {press.busy ? 'Checking…' : 'Mark checked'}
        </Button>
      )}
      {refused && <p role="alert" className="break-words text-sm text-danger-fg">{refused}</p>}
      <PressError error={press.error} />
      <ConfirmActionDialog
        open={asking}
        onOpenChange={setAsking}
        title="Open this store again?"
        description="It goes back to work and has to be checked again. What was saved stays in the history."
        confirmLabel="Open again"
        confirmDisabled={!reason.trim()}
        onConfirm={reopen}
      >
        <label className="block space-y-1">
          <span className="block text-sm font-medium">Why open it again?</span>
          <Input className={TAP_ALWAYS} maxLength={200} value={reason} onChange={(e) => setReason(e.target.value)} />
        </label>
      </ConfirmActionDialog>
    </div>
  )
}
