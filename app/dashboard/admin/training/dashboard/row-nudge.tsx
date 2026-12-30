'use client'
// app/dashboard/admin/training/dashboard/row-nudge.tsx
//
// The one-row "Nudge" of the Training lists (Onboarding dashboard, Refreshers): the call with its failure handling, and the button showing it.

import { useCallback, useState } from 'react'
import { Bell, Check } from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { actionFailureText, maybeDoneText } from '@/lib/ui/failure-text'
import { isNextRedirect } from '@/lib/offline/queue-handlers'
import { TAP_MD } from '@/lib/ui/tap-target'

export type NudgeState = 'sending' | 'done' | 'error'

/** `send` makes the server call for one guard; `crumb` names the list in the breadcrumb of a call that did not arrive. */
export function useRowNudge(crumb: string, send: (employeeId: string) => Promise<{ ok: true } | { ok: false; error: string }>) {
  const [nudged, setNudged] = useState<Record<string, NudgeState>>({})
  const onNudge = useCallback(async (employeeId: string) => {
    const settle = (state: NudgeState) => setNudged((s) => ({ ...s, [employeeId]: state }))
    settle('sending')
    try {
      const r = await send(employeeId)
      settle(r.ok ? 'done' : 'error')
      if (!r.ok) toast.error(r.error)
    } catch (e) {
      if (isNextRedirect(e)) return
      addBreadcrumbLazy('action.rejected', crumb)
      settle('error')
      toast.error(actionFailureText(e, maybeDoneText('Nudge', 'sent')))
    }
  }, [crumb, send])
  return { nudged, onNudge }
}

export function NudgeButton({ state, onClick }: { state: NudgeState | undefined; onClick: () => void }) {
  return (
    <Button type="button" variant="outline" className={TAP_MD} disabled={state === 'sending' || state === 'done'} onClick={onClick}>
      {state === 'done' ? <Check aria-hidden="true" /> : <Bell aria-hidden="true" />}
      {state === 'done' ? 'Nudged' : state === 'sending' ? 'Nudging…' : state === 'error' ? 'Retry' : 'Nudge'}
    </Button>
  )
}
