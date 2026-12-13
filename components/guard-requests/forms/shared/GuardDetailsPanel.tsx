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
    return <div className="text-xs text-muted-foreground italic">Loading guard details…</div>
  }
  if (error) {
    return <div className="text-xs text-danger-fg">{error}</div>
  }
  if (!d) {
    return <div className="text-xs text-muted-foreground italic">No guard details available.</div>
  }

  const years = Math.floor(d.tenureMonths / 12)
  const months = d.tenureMonths % 12
  const tenure = `${years} year${years === 1 ? '' : 's'} ${months} mo`

  return (
    <div className="space-y-3 text-sm">
      <div className="px-3 py-2 bg-card border rounded-md">
        <div className="text-xs uppercase tracking-wide font-bold text-muted-foreground">Tenure</div>
        <div className="text-sm font-semibold">{tenure}</div>
        <div className="text-xs text-muted-foreground">Hired {d.hireDate ?? '—'}</div>
      </div>

      <div>
        <div className="text-xs uppercase tracking-wide font-bold text-muted-foreground mb-1">Past {requestType.replace('_', ' ')} count</div>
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
    <div className="text-center px-2 py-2 bg-card border rounded-md">
      <div className="text-lg font-bold text-foreground leading-none">{value}</div>
      <div className="text-xs uppercase tracking-wide text-muted-foreground mt-1">{label}</div>
    </div>
  )
}
