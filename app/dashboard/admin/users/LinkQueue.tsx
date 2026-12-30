'use client'

import { useCallback, useRef, useState } from 'react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import LinkAccountConfirmDialog from './LinkAccountConfirmDialog'
import { useLinkedRows } from './LinkedRows'

export type QueueItem = { userId: string; email: string | null; code: string; employeeId: string; submittedAt: string | null }

/**
 * "Link one by one": several waiting sign-ups linked one after another, each in the same confirmation as a single link. The list is
 * fixed when it opens (rows leaving or re-sorting never change who is next), and the page repaints once, at the end or on Stop.
 * Keep it mounted when there is nothing to offer: the dialog outlives the rows it was opened from.
 */
export default function LinkQueue({ items }: { items: QueueItem[] }) {
  const linkedRows = useLinkedRows()
  const markLinked = linkedRows?.markLinked
  const markOwed = linkedRows?.markOwed
  const [run, setRun] = useState<{ list: QueueItem[]; at: number } | null>(null)
  const tally = useRef({ linked: new Set<string>(), skipped: 0, owed: false })

  const onLinked = useCallback((accountId: string) => { tally.current.linked.add(accountId); markLinked?.(accountId) }, [markLinked])
  // Also kept by the linked rows: the admin can leave the page before the queue ends.
  const onOwed = useCallback(() => { tally.current.owed = true; markOwed?.() }, [markOwed])

  function start() {
    tally.current = { linked: new Set(), skipped: 0, owed: false }
    setRun({ list: items, at: 0 })
  }

  function end() {
    const { linked, skipped, owed } = tally.current
    setRun(null)
    if (linked.size > 0 || owed) void linkedRows?.refresh()
    if (linked.size > 0 || skipped > 0) toast.success(`Linked ${linked.size}, skipped ${skipped}.`)
  }

  function next() {
    if (run && run.at + 1 < run.list.length) setRun({ list: run.list, at: run.at + 1 })
    else end()
  }

  const item = run?.list[run.at]

  return (
    <>
      {items.length >= 2 && (
        <Button type="button" className={cn(TAP_MD, 'mb-2 self-start')} onClick={start}>
          Link one by one ({items.length})
        </Button>
      )}
      {run && item && (
        <LinkAccountConfirmDialog
          open
          onOpenChange={(open) => { if (!open) end() }}
          userId={item.userId}
          email={item.email}
          code={item.code}
          claimedCode={item.code}
          expectedEmployeeId={item.employeeId}
          bindPreviewToEmployee
          submittedAt={item.submittedAt}
          queue={{
            position: run.at + 1,
            total: run.list.length,
            onLinked,
            onOwed,
            onNext: next,
            onSkip: () => { tally.current.skipped += 1; next() },
          }}
        />
      )}
    </>
  )
}
