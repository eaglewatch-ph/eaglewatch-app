// app/dashboard/supervisors-portal/roster/forms/shared/GuardDetailsPanel.tsx
'use client'

import { useEffect, useState } from 'react'
import { fetchGuardDetails } from '@/lib/guard-requests/decision-support-actions'
import type { GuardDetails } from '@/lib/guard-requests/decision-support-pure'
import type { RequestType } from '@/lib/guard-requests/types'
import { whenStreamSettled } from '@/lib/ui/stream-settled'
import { failedText, actionFailureText } from '@/lib/ui/failure-text'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'

// Read-only decision support. Never put a form input in here: every state below except the loaded one replaces the
// whole body, so an input inside would vanish on a null (out of scope) or failed read. The VL form's required
// Unused Recruit Benefit lives next to this panel (shared/RecruitBenefitBlock.tsx).
export default function GuardDetailsPanel({
  guardId, requestType,
}: {
  guardId: string
  requestType: RequestType
}) {
  const [d, setD] = useState<GuardDetails | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    if (!guardId) {
      setD(null) // never leave a previous guard's details on screen
      setError(null)
      setLoading(false)
      return
    }

    let cancelled = false
    setLoading(true)
    setError(null)

    // // Not before the page has finished streaming in (lib/ui/stream-settled.ts).
    whenStreamSettled()
      .then(() => (cancelled ? null : fetchGuardDetails(guardId, requestType)))
      .then((details) => {
        if (cancelled) return
        setD(details) // null = out of scope: falls through to "No guard details available."
        setLoading(false)
      })
      .catch((e) => {
        if (cancelled) return
        // Rule S: fixed text, never the exception's own.
        addBreadcrumbLazy('action.rejected', 'guard-requests:fetchGuardDetails')
        setError(actionFailureText(e, failedText('Loading guard details')))
        setLoading(false)
      })

    return () => { cancelled = true }
  }, [guardId, requestType])

  if (loading) {
    return <div className="text-xs text-slate-400 italic">Loading guard details…</div>
  }
  if (error) {
    return <div className="text-xs text-rose-600">{error}</div>
  }
  if (!d) {
    return <div className="text-xs text-slate-400 italic">No guard details available.</div>
  }

  const years = Math.floor(d.tenureMonths / 12)
  const months = d.tenureMonths % 12
  const tenure = `${years} year${years === 1 ? '' : 's'} ${months} mo`

  return (
    <div className="space-y-3 text-sm">
      <div className="px-3 py-2 bg-white border border-slate-200 rounded-md">
        <div className="text-[10px] uppercase tracking-wide font-bold text-slate-500">Tenure</div>
        <div className="text-sm font-semibold">{tenure}</div>
        <div className="text-[10px] text-slate-400">Hired {d.hireDate ?? '—'}</div>
      </div>

      <div>
        <div className="text-[10px] uppercase tracking-wide font-bold text-slate-500 mb-1">Past {requestType.replace('_', ' ')} count</div>
        <div className="grid grid-cols-3 gap-2">
          <Count label="3 mo"  value={d.pastCounts.last3mo} />
          <Count label="6 mo"  value={d.pastCounts.last6mo} />
          <Count label="12 mo" value={d.pastCounts.last12mo} />
        </div>
      </div>
    </div>
  )
}

function Count({ label, value }: { label: string; value: number }) {
  return (
    <div className="text-center px-2 py-2 bg-white border border-slate-200 rounded-md">
      <div className="text-lg font-bold text-slate-900 leading-none">{value}</div>
      <div className="text-[10px] uppercase tracking-wide text-slate-500 mt-1">{label}</div>
    </div>
  )
}
