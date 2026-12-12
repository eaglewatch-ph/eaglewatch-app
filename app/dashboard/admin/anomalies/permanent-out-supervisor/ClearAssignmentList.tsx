// app/dashboard/admin/anomalies/permanent-out-supervisor/ClearAssignmentList.tsx
'use client'

import { useMemo, useState, useTransition } from 'react'
import { toast } from 'sonner'
import type { AnomalyItem } from '@/lib/dashboard/anomalies/types'
import { AnomalyListPage } from '@/components/dashboard/anomalies/AnomalyListPage'
import { Button } from '@/components/ui/button'
import { TAP_MD } from '@/lib/ui/tap-target'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import { clearPermanentOutAssignments, type ClearPair } from './actions'
import { actionFailureText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'

type Props = {
  title: string
  subtitle?: string
  items: AnomalyItem[]
  filename: string
  page: number
  perPage: number
  canClear: boolean
}

// The AnomalyItem.id is a composite "employeeId:detachmentId" (one person can
// hold a stale row on several detachments). Split it back into a delete pair.
function idToPair(id: string): ClearPair {
  const [employeeId, detachmentId] = id.split(':')
  return { employeeId, detachmentId }
}

export default function ClearAssignmentList({
  title, subtitle, items, filename, page, perPage, canClear,
}: Props) {
  const safeRefresh = useSafeRefresh()
  const [picked, setPicked] = useState<Set<string>>(new Set())
  const [pending, startTransition] = useTransition()
  const allIds = useMemo(() => items.map((i) => i.id), [items])
  // The effective selection is `picked ∩ items` at render: a repaint (a skip, a delete of nothing,
  // another admin's change) can remove rows the user ticked, and the count and the action must follow.
  const selected = useMemo(() => new Set(allIds.filter((id) => picked.has(id))), [allIds, picked])

  function toggleRow(id: string) {
    setPicked((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }
  function togglePage(idsOnPage: string[], checked: boolean) {
    setPicked((prev) => {
      const next = new Set(prev)
      for (const id of idsOnPage) {
        if (checked) next.add(id)
        else next.delete(id)
      }
      return next
    })
  }

  function runClear(ids: string[]) {
    if (ids.length === 0) return
    // clearPermanentOutAssignments no longer revalidatePath: this handler is the one repaint.
    // It deletes pair by pair, so a returned failure (or a rejection) can follow earlier deletes
    // that already landed: repaint on those paths too, or the list shows rows that are gone.
    startTransition(async () => {
      let repaint = false
      try {
        const res = await clearPermanentOutAssignments(ids.map(idToPair))
        // The action returned (ok or a returned error): the server answered, so a connection-lost toast / armed retry from an earlier rejected
        // clear is stale (h34). Every path below repaints anyway through the probe, so the owed flag adds nothing.
        noteServerReached()
        if (!res.ok) {
          toast.error(res.error)
          repaint = true
          return
        }
        toast.success(
          `Cleared ${res.cleared} stale assignment${res.cleared === 1 ? '' : 's'}.`,
        )
        setPicked(new Set())
        await safeRefresh({ startTransition })
      } catch (e) {
        addBreadcrumbLazy('action.rejected', 'anomalies-permanent-out:clear')
        toast.error(actionFailureText(e, 'Clear failed — check your connection and try again. Some assignments may already be cleared.'))
        if (!isSignedOutRejection(e)) repaint = true
      } finally {
        // Inside the transition: the lock must not drop before the (probed) repaint is decided.
        if (repaint) await safeRefresh()
      }
    })
  }

  const selectionToolbar = canClear ? (
    <div className="flex items-center gap-3 flex-wrap rounded-lg border border-gray-200 bg-gray-50 px-4 py-3">
      <span className="text-sm text-gray-600">
        {selected.size} selected
      </span>
      <Button
        size="sm"
        variant="destructive"
        className={TAP_MD}
        disabled={selected.size === 0 || pending}
        onClick={() => runClear([...selected])}
      >
        {pending ? 'Clearing…' : 'Clear selected'}
      </Button>
      <Button
        size="sm"
        variant="outline"
        className={TAP_MD}
        disabled={pending || allIds.length === 0}
        onClick={() => setPicked(new Set(allIds))}
      >
        Select all ({allIds.length})
      </Button>
      {selected.size > 0 && (
        <Button size="sm" variant="ghost" className={TAP_MD} disabled={pending} onClick={() => setPicked(new Set())}>
          Clear selection
        </Button>
      )}
    </div>
  ) : undefined

  return (
    <AnomalyListPage
      title={title}
      subtitle={subtitle}
      items={items}
      filename={filename}
      page={page}
      perPage={perPage}
      selectable={canClear}
      selectedIds={selected}
      onToggleRow={toggleRow}
      onTogglePage={togglePage}
      selectionToolbar={selectionToolbar}
      renderRowAction={
        canClear
          ? (item) => (
              <Button
                size="sm"
                variant="outline"
                className={TAP_MD}
                disabled={pending}
                onClick={() => runClear([item.id])}
              >
                Clear
              </Button>
            )
          : undefined
      }
    />
  )
}
