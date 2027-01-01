'use client'

// The position history of one person, beside the Supervisors list.

import { useEffect, useState } from 'react'
import PositionHistoryList from '@/components/employees/PositionHistoryList'
import { LoadFailedAlert } from '@/components/ui/load-failed-alert'
import { PhtDate } from '@/components/datetime/PhtDate'
import { tenureText } from '@/lib/employees/supervisor-periods'
import type { PersonHistory } from '@/lib/employees/position-history'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { isSignedOutRejection } from '@/lib/auth/signed-out'
import { actionFailureText, loadFailedText } from '@/lib/ui/failure-text'
import { useSafeRefresh } from '@/lib/ui/safe-refresh'
import { loadPositionHistory } from './load-actions'
import { addPositionPeriod, correctPositionPeriods } from './mutations'
import OneItemSheet from './OneItemSheet'

interface Props {
  detachmentId: string
  employeeId: string
  name: string
  today: string
  canEdit: boolean
  onClose: () => void
}

export default function PositionHistoryPanel({ detachmentId, employeeId, name, today, canEdit, onClose }: Props) {
  const [history, setHistory] = useState<PersonHistory | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [attempt, setAttempt] = useState(0)
  const safeRefresh = useSafeRefresh()

  useEffect(() => {
    let live = true
    setLoadError(null)
    loadPositionHistory(detachmentId, employeeId)
      .then((h) => { if (live) setHistory(h) })
      .catch((e: unknown) => {
        if (!live) return
        addBreadcrumbLazy('action.rejected', 'detachment-supervisors:history')
        setLoadError(actionFailureText(e, loadFailedText('the position history')))
        if (!isSignedOutRejection(e)) void safeRefresh()
      })
    return () => { live = false }
  }, [detachmentId, employeeId, attempt, safeRefresh])

  const reload = () => setAttempt((a) => a + 1)

  return (
    <OneItemSheet title={`${name} · Position history`} wide onClose={onClose}
      description={history ? (
        <>
          {history.joinedOn && <>In Eaglewatch since <PhtDate ymd={history.joinedOn} /> · </>}
          Tenure: {tenureText(history.joinedOn, history.supervisorSince, today)}
        </>
      ) : 'Every position they have held.'}>
      {loadError && <LoadFailedAlert what="the position history" onRetry={reload} />}
      {!history && !loadError && <p className="text-sm text-muted-foreground">Loading…</p>}
      {history && (
        <PositionHistoryList history={history} today={today} onChanged={reload}
          edit={canEdit ? {
            correct: (edits) => correctPositionPeriods(detachmentId, edits),
            add: (period) => addPositionPeriod(detachmentId, { employeeId, ...period }),
          } : undefined} />
      )}
    </OneItemSheet>
  )
}
