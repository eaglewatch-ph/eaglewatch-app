'use client'

// Amber, non-blocking notice inside every "terminate this store" surface: guards still there, and duty dated after the chosen
// last day. Shows nothing when nothing applies; it never disables the surface's own button.

import { useEffect, useState } from 'react'
import { getCloseStoreActivity } from '@/app/dashboard/admin/clients/detachments/close-warning-actions'
import { CLOSE_STORE_CHECK_FAILED, closeStoreWarningLines } from '@/lib/detachments/close-warning'
import { isRealDate } from '@/lib/detachments/termination'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { actionFailureText } from '@/lib/ui/failure-text'
import type { BulkSelection } from '@/components/admin/queue-page/bulk-selection'

type Props = {
  /** The store(s) about to be terminated: one id, or a bulk selection. */
  stores: BulkSelection
  /** The chosen termination date; nothing is read until it is a real day, not after `today`. */
  endDate: string
  /** The PHT day from the parent (never the client clock). */
  today?: string
}

export default function CloseStoreWarning({ stores, endDate, today }: Props) {
  const usable = isRealDate(endDate) && (!today || endDate <= today)
  // One key per question (callers build `stores` afresh each render): an answer is shown only while its own question is on screen.
  const key = usable ? JSON.stringify([endDate, stores]) : ''
  const [answer, setAnswer] = useState<{ key: string; lines: string[] } | null>(null)

  useEffect(() => {
    if (!key) return
    let live = true
    const [date, asked] = JSON.parse(key) as [string, BulkSelection]
    // Debounced: typing a date passes through several real days.
    const timer = setTimeout(async () => {
      let lines: string[]
      try {
        const res = await getCloseStoreActivity({ stores: asked, endDate: date })
        // a rate-limited answer has no `ok`
        lines = 'ok' in res && res.ok ? closeStoreWarningLines(res.data, date, res.storeCount) : [CLOSE_STORE_CHECK_FAILED]
      } catch (e) {
        addBreadcrumbLazy('action.rejected', 'detachment:close-warning')
        lines = [actionFailureText(e, CLOSE_STORE_CHECK_FAILED)]
      }
      if (live) setAnswer({ key, lines })
    }, 300)
    return () => {
      live = false
      clearTimeout(timer)
    }
  }, [key])

  if (!key || answer?.key !== key || answer.lines.length === 0) return null
  return (
    <div role="status" className="space-y-1 rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800">
      {answer.lines.map((line) => <p key={line}>{line}</p>)}
    </div>
  )
}
