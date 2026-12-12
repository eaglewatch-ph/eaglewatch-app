'use client'

import { useEffect, useState } from 'react'
import { History } from 'lucide-react'
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@/components/ui/sheet'
import { TAP_MD } from '@/lib/ui/tap-target'
import { loadGroupHistory } from '@/lib/store-groups/history-actions'
import type { GroupHistoryRun } from '@/lib/store-groups/history'

export default function GroupHistoryButton({ clientId }: { clientId: string }) {
  const [open, setOpen] = useState(false)
  const [runs, setRuns] = useState<GroupHistoryRun[] | null>(null)
  const [truncated, setTruncated] = useState(false)
  const [failed, setFailed] = useState(false)

  useEffect(() => {
    if (!open) return
    let cancelled = false
    setRuns(null); setFailed(false); setTruncated(false)
    loadGroupHistory(clientId)
      .then((res) => { if (!cancelled) { if ('error' in res) setFailed(true); else { setRuns(res.runs); setTruncated(res.truncated) } } })
      .catch(() => { if (!cancelled) setFailed(true) })   // actions reject after a deploy
    return () => { cancelled = true }
  }, [open, clientId])

  return (
    <>
      <button type="button" onClick={() => setOpen(true)}
        className={`${TAP_MD} inline-flex items-center gap-1 rounded border border-gray-300 px-2 text-xs text-gray-700 hover:bg-gray-50`}>
        <History className="h-3.5 w-3.5" aria-hidden /> Group changes
      </button>
      <Sheet open={open} onOpenChange={setOpen}>
        <SheetContent side="right" className="w-full overflow-y-auto sm:w-[480px]">
          <SheetHeader>
            <SheetTitle>Group changes</SheetTitle>
            <SheetDescription>Group numbers, names and relievers changed for this client, newest first.</SheetDescription>
          </SheetHeader>
          {failed ? <p role="alert" className="text-sm text-red-600">Couldn&apos;t load group changes. Try again.</p>
            : runs == null ? <p className="text-sm text-gray-500">Loading…</p>
            : runs.length === 0 ? <p className="text-sm text-gray-500">No group changes yet.</p>
            : (
              <>
                {truncated && <p className="mb-2 text-xs text-gray-500">Showing the latest changes only</p>}
                <ol className="space-y-3">
                  {runs.map((r) => (
                    <li key={r.runId} className="rounded border border-gray-200 p-2">
                      <p className="text-xs text-gray-500">{r.at} · {r.source} · {r.actor}</p>
                      <ul className="mt-1 list-disc pl-4 text-sm text-gray-800">
                        {r.lines.map((l, i) => <li key={i}>{l}</li>)}
                      </ul>
                    </li>
                  ))}
                </ol>
              </>
            )}
        </SheetContent>
      </Sheet>
    </>
  )
}
