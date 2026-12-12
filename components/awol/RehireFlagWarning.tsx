// components/awol/RehireFlagWarning.tsx
'use client'

// PR12 rehire flag: advisory amber panel on the AO-family movement forms
// (assignment_order / for_interview / for_ojt). Fetches on mount via server
// action; renders nothing when unflagged. The hard AO block stays server-side
// (has_blocking_tag in submitMovement) — the one-click button arms it.
import { useEffect, useState, useTransition } from 'react'
import Link from 'next/link'
import { AlertTriangle } from 'lucide-react'
import type { RehireFlag } from '@/lib/awol/rehire-flag'
import { getRehireFlagForGuard } from '@/app/dashboard/admin/deployment/guard-movement/actions'
import { createRehireClearanceTag } from '@/app/dashboard/admin/non-conforming-tags/actions'
import DisciplineCaseChip from '@/components/awol/DisciplineCaseChip'
import { whenStreamSettled } from '@/lib/ui/stream-settled'

export default function RehireFlagWarning({ guardId, guardName }: { guardId: string; guardName: string }) {
  const [flag, setFlag] = useState<RehireFlag | null>(null)
  const [tagged, setTagged] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [pending, startTransition] = useTransition()
  // Rides back with the flag rather than arriving as a prop — see the comment
  // on getRehireFlagForGuard. Starts false so the button never flashes before
  // the permission is known.
  const [canTag, setCanTag] = useState(false)

  useEffect(() => {
    let cancelled = false
    // Not before the page has finished streaming in (lib/ui/stream-settled.ts).
    whenStreamSettled().then(() => (cancelled ? null : getRehireFlagForGuard(guardId))).then((res) => {
      if (cancelled || !res) return
      if ('ok' in res) {
        setCanTag(res.canTag)
        if (res.flag?.flagged) setFlag(res.flag)
      }
    }).catch(() => {})
    return () => { cancelled = true }
  }, [guardId])

  if (!flag) return null

  const latest = flag.evidence[0]
  const tag = flag.clearanceTag
  const hasLiveBlockingTag = tagged || (tag != null && tag.resolvedAt == null && tag.blocking)

  function addTag() {
    setError(null)
    startTransition(async () => {
      const remarks = `Prior stint ended permanent AWOL${latest?.date ? ` on ${latest.date}` : ''}${latest?.detachmentName ? ` at ${latest.detachmentName}` : ''}${latest?.iasLink ? `; discipline case ${latest.iasLink.blotterCaseNo}` : ''}. Filed from the movement form.`
      const res = await createRehireClearanceTag(guardId, { remarks })
      if ('error' in res) { setError(res.error); return }
      setTagged(true)
    })
  }

  return (
    <div className="rounded-md border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900 space-y-1.5">
      <p className="font-medium inline-flex items-center gap-1.5">
        <AlertTriangle className="h-4 w-4 flex-none" aria-hidden />
        {guardName} was previously out on permanent AWOL
        {latest?.date ? ` (${latest.date}${latest.detachmentName ? ` · ${latest.detachmentName}` : ''})` : ''}
      </p>
      <p className="flex items-center gap-2 flex-wrap">
        {latest?.iasLink && <DisciplineCaseChip iasId={latest.iasLink.id} blotterCaseNo={latest.iasLink.blotterCaseNo} />}
        <Link href={`/dashboard/admin/human-resources/employees/${guardId}?tab=awol-cases`} className="underline">
          View AWOL history
        </Link>
      </p>
      {hasLiveBlockingTag ? (
        <p className="text-amber-800">
          Blocking clearance tag on file — resolve it under{' '}
          <Link href="/dashboard/admin/non-conforming-tags" className="underline">Non-Conforming Tags</Link>{' '}
          before an Assignment Order can be issued.
        </p>
      ) : (
        <div className="flex items-center gap-2 flex-wrap">
          {tag && tag.resolvedAt != null && (
            <span className="text-amber-700">Previous clearance tag resolved {tag.resolvedAt.slice(0, 10)}.</span>
          )}
          {tag && tag.resolvedAt == null && !tag.blocking && (
            <span className="text-amber-700">A non-blocking clearance tag is on file — it won&apos;t stop an Assignment Order. Add a blocking one:</span>
          )}
          {canTag ? (
            <button
              type="button"
              onClick={addTag}
              disabled={pending}
              className="rounded-md border border-amber-400 bg-white px-2 py-1 text-xs font-medium text-amber-900 hover:bg-amber-100 disabled:opacity-50"
            >
              {pending ? 'Adding…' : 'Add blocking clearance tag'}
            </button>
          ) : (
            <span className="text-amber-700">
              No blocking clearance tag on file — ask Human Resources to add one.
            </span>
          )}
        </div>
      )}
      {error && <p className="text-red-700">{error}</p>}
    </div>
  )
}
