// app/dashboard/admin/clients/detachments/[id]/supervisors-tab/SupervisorsTab.tsx
//
// The Supervisors tab loads on demand.
//
// It used to be an async server component handed to DetachmentForm as a slot.
// An un-suspended async slot is rendered as part of the page's RSC response, so
// its work ran on every view of the detachment page — 13 queries (the
// assignable-employee picker, the assignment rows, six for the allowance
// computation, a duplicate tier read, three for the audit log) for a tab that is
// not the default and that most visits never open.
//
// Now it is a client panel that asks for its data the first time its tab is
// actually shown. `renderKey` changes on every server render of the page, which
// is what makes a change elsewhere (upsertAllowance and friends all call
// revalidatePath) refresh this panel the way a server component would have:
// visible → refetch now, hidden → refetch on next open.
'use client'

import { useEffect, useRef, useState } from 'react'
import Link from 'next/link'
import { Skeleton } from '@/components/ui/skeleton'
import { useTabActive } from '@/components/master-lists/TabActive'
import SupervisorsTable from './SupervisorsTable'
import AllowanceTable from './AllowanceTable'
import AllowanceAuditPanel from './AllowanceAuditPanel'
import { loadSupervisorsTab } from './load-actions'
import type { SupervisorsTabData } from './data'
import { cn } from '@/lib/utils'
import { TAP_MD } from '@/lib/ui/tap-target'
import { whenStreamSettled } from '@/lib/ui/stream-settled'
import { actionFailureText, loadFailedText } from '@/lib/ui/failure-text'
import { useDetachmentFormSavedListener } from '@/lib/detachments/form-dirty'

interface Props {
  detachmentId: string
  /** Regenerated on every server render of the page — see the note above. */
  renderKey: string
}

export default function SupervisorsTab({ detachmentId, renderKey }: Props) {
  const active = useTabActive()
  const [data, setData] = useState<SupervisorsTabData | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [attempt, setAttempt] = useState(0)
  const [servedKey, setServedKey] = useState<string | null>(null)
  // Keyed on the in-flight request rather than cancelled in cleanup, so React's
  // development double-invoke doesn't fire two loads or strand the panel.
  const inFlight = useRef<string | null>(null)

  const wanted = `${renderKey}#${attempt}`

  // A save does not revalidate this page, so reload the tab (the SA group hint depends on the saved assignment). Hidden → on next open.
  useDetachmentFormSavedListener(() => setAttempt((a) => a + 1))

  useEffect(() => {
    if (!active) return
    if (servedKey === wanted || inFlight.current === wanted) return
    inFlight.current = wanted
    setError(null)
    // Not before the page has finished streaming in (lib/ui/stream-settled.ts).
    whenStreamSettled()
      .then(() => (inFlight.current === wanted ? loadSupervisorsTab(detachmentId) : null))
      .then((d) => {
        if (inFlight.current !== wanted || !d) return
        setData(d)
        setServedKey(wanted)
      })
      .catch((e: unknown) => {
        if (inFlight.current !== wanted) return
        setError(actionFailureText(e, loadFailedText('the Supervisors tab')))
      })
  }, [active, wanted, servedKey, detachmentId])

  if (error && !data) {
    return (
      <div className="rounded-xl border border-red-200 bg-red-50 p-4 text-sm text-red-800">
        <p>{error}</p>
        <button
          type="button"
          onClick={() => setAttempt((a) => a + 1)}
          className={cn(TAP_MD, 'mt-2 rounded border border-red-300 bg-white px-3 py-1.5 text-sm font-medium text-red-700 hover:bg-red-100')}
        >
          Try again
        </button>
      </div>
    )
  }

  if (!data) {
    return (
      <div className="space-y-6">
        <Skeleton className="h-64 rounded-xl" />
        <Skeleton className="h-72 rounded-xl" />
        <Skeleton className="h-12 rounded-xl" />
      </div>
    )
  }

  return (
    <div className="space-y-6 min-w-0 max-w-full">
      {/* A failed refresh keeps the last good data on screen rather than
          replacing a working table with an error box. */}
      {error && (
        <p className="rounded border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800">
          Showing the last loaded values — refreshing them failed: {error}
        </p>
      )}
      {data.saGroupHint && (
        <p className="text-xs text-muted-foreground">
          {data.saGroupHint.saName}&apos;s other stores are in {data.saGroupHint.groups.length === 1 ? 'group' : 'groups'}{' '}
          {data.saGroupHint.groups.join(', ')}.{' '}
          {data.saGroupHint.move.kind === 'link' ? (
            <>
              To keep this store with them, use {data.saGroupHint.move.label} on the{' '}
              {/* tap-ok: inline prose link mid-sentence */}
              <Link href={data.saGroupHint.move.href} className="text-link underline">Manpower page</Link>.
            </>
          ) : data.saGroupHint.move.kind === 'no_requirement' ? (
            'This store has no current staffing requirement, so it is not on the Manpower page and cannot be moved there.'
          ) : (
            'Ask an admin who can edit Manpower groups to move it.'
          )}
        </p>
      )}
      <SupervisorsTable
        detachmentId={detachmentId}
        options={data.supervisors}
        defaultAssigned={data.assignedSupervisors}
        postedUnassigned={data.postedUnassigned}
        today={data.today}
      />
      <AllowanceTable
        rows={data.rows}
        headcount={data.headcount}
        headcountScope={data.headcountScope}
        tiers={data.tiers}
        detachmentId={detachmentId}
        headChips={data.headChips}
      />
      <AllowanceAuditPanel entries={data.audit} />
    </div>
  )
}
