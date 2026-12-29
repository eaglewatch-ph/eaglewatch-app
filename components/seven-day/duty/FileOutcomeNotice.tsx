'use client'

// The words about the last send of reasons: every group by name, except the filed ones, which are only counted.
import { useEffect, useRef } from 'react'
import { Button } from '@/components/ui/button'
import { TAP_MD } from '@/lib/ui/tap-target'
import type { FileOutcome } from './use-file-reasons'

export function FileOutcomeNotice({ outcome, onDismiss }: { outcome: FileOutcome; onDismiss: () => void }) {
  const ref = useRef<HTMLDivElement>(null)
  // The send buttons sit at the bottom of long blocks; the answer must not arrive out of sight.
  useEffect(() => { ref.current?.scrollIntoView?.({ block: 'nearest' }) }, [outcome])
  // Names hold a comma ("Last, First"), so they are told apart by a semicolon.
  return (
    <div ref={ref} role="status" className="flex flex-wrap items-start gap-2 rounded-lg border bg-info-bg p-3 text-sm text-info-fg">
      <div className="mr-auto min-w-0 space-y-1 break-words">
        {outcome.failure && <p>{outcome.failure}</p>}
        {outcome.sent && <p>Sent for approval: {outcome.sent}.</p>}
        {outcome.refused.map((r) => <p key={r.key}>Not sent: {r.name}: {r.error}</p>)}
        {outcome.unknown.length > 0 && <p>We could not confirm: {outcome.unknown.join('; ')}. Check the list before trying again.</p>}
        {outcome.notTried.length > 0 && <p>Not tried: {outcome.notTried.join('; ')}.</p>}
      </div>
      <Button type="button" variant="outline" className={TAP_MD} onClick={onDismiss}>Dismiss</Button>
    </div>
  )
}
