'use client'

import { useEffect, useState, useTransition } from 'react'
import { Bell } from 'lucide-react'
import { nudgeCiOwner, getCiNudgeStatus, type CiNudgeStatus } from './nudge-actions'
import { NudgedAgoChip } from '@/app/dashboard/admin/discipline-cases/NudgedAgoChip'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { maybeDoneText, actionFailureText } from '@/lib/ui/failure-text'
import { formatPhtDateTime } from '@/lib/datetime/pht-datetime'

/** "Nudge owner" for an UNRESOLVED incident (admins only; the caller decides who sees it). Reminds the owner, else the filer, in-app and by
 *  email; a second click inside the 12 h cooldown is refused by the server with a plain message. `initialStatus` is the last nudge when
 *  the page already read it; leave it undefined to have the button read it itself (the quick-look panel). The chip is painted from the
 *  action's own result, never from the device clock or a refresh. */
export function CiNudgeButton({ incidentId, initialStatus }: { incidentId: string; initialStatus?: CiNudgeStatus }) {
  const [status, setStatus] = useState<CiNudgeStatus | undefined>(initialStatus)
  const [msg, setMsg] = useState<{ tone: 'ok' | 'err'; text: string } | null>(null)
  const [pending, start] = useTransition()

  useEffect(() => {
    if (initialStatus !== undefined) return
    let cancelled = false
    getCiNudgeStatus(incidentId)
      .then((s) => { if (!cancelled) setStatus(s) })
      .catch(() => {
        // Only the chip is missing: the server still enforces the cooldown on the write.
        addBreadcrumbLazy('load.failed', 'ci-nudge:status')
        if (!cancelled) setStatus(null)
      })
    return () => { cancelled = true }
  }, [incidentId, initialStatus])

  function fire() {
    setMsg(null)
    start(async () => {
      try {
        const res = await nudgeCiOwner(incidentId)
        if (res.ok) {
          setStatus({ nudgedAt: res.nudgedAt, nudgedByName: 'You' })
          setMsg({ tone: 'ok', text: 'Reminder sent.' })
        } else {
          setMsg({ tone: 'err', text: res.error })
        }
      } catch (e) {
        addBreadcrumbLazy('action.rejected', 'ci-nudge:send')
        setMsg({ tone: 'err', text: actionFailureText(e, maybeDoneText('Nudge', 'sent')) })
      }
    })
  }

  return (
    <div className="space-y-1.5">
      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          onClick={fire}
          disabled={pending}
          title="Remind the case owner (or the person who filed it, when nobody owns it) by notification and email"
          className={cn(TAP_MD, 'inline-flex items-center justify-center gap-1.5 rounded-md border border-amber-300 bg-amber-50 px-3 py-1.5 text-xs font-medium text-amber-800 hover:bg-amber-100 disabled:opacity-50')}
        >
          <Bell className="h-3.5 w-3.5" aria-hidden="true" />
          {pending ? 'Nudging…' : 'Nudge owner'}
        </button>
        {status && (
          <NudgedAgoChip
            at={status.nudgedAt}
            title={`${formatPhtDateTime(status.nudgedAt, 'medium')}${status.nudgedByName ? ` · ${status.nudgedByName}` : ''}`}
          />
        )}
      </div>
      {msg && <p role="status" className={`text-xs ${msg.tone === 'ok' ? 'text-emerald-600' : 'text-amber-700'}`}>{msg.text}</p>}
    </div>
  )
}
