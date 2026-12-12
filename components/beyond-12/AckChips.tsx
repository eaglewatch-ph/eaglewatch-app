'use client'

// Who has acknowledged a Beyond 12 / Unmanned Post report: one chip per department, an Acknowledge button for a department the
// viewer holds (Final reports only), and Reopen for an admin once both have acknowledged. Every handler: one action call, a fixed
// retry sentence on a caught failure + an `action.rejected` breadcrumb + ONE safe refresh (success is refreshed by the action's revalidate).

import { useState } from 'react'
import { toast } from 'sonner'
import ConfirmActionDialog from '@/components/ConfirmActionDialog'
import { PhtDateTime } from '@/components/datetime/PhtDateTime'
import { Button } from '@/components/ui/button'
import { Textarea } from '@/components/ui/textarea'
import { acknowledgeBeyond12, reopenBeyond12 } from '@/lib/beyond-12/actions'
import { BEYOND_12_MESSAGES } from '@/lib/beyond-12/action-types'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { actionFailureText, maybeDoneText } from '@/lib/ui/failure-text'
import { noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import { isSignedOutRejection } from '@/lib/auth/signed-out'
import { TAP_ALWAYS } from '@/lib/ui/tap-target'
import type { Beyond12Dept } from '@/types/reports'

export type AckInfo = { at: string | null; name: string | null }

const REASON_MAX = 500

const DEPT_LABEL: Record<Beyond12Dept, string> = { deployment: 'Post Deployment', manhour: 'Manhour' }

function useRunner(verb: string, done: string, breadcrumb: string) {
  const safeRefresh = useSafeRefresh()
  const [busy, setBusy] = useState(false)
  async function run(call: () => Promise<{ error?: string; ok?: true }>, success: string): Promise<boolean> {
    setBusy(true)
    try {
      const res = await call()
      const refreshOwed = noteServerReached()
      if (res.error) {
        toast.error(res.error)
        // A changed report (or any returned error) is shown again from the database.
        if (refreshOwed || res.error === BEYOND_12_MESSAGES.ackStale) await safeRefresh()
        return false
      }
      toast.success(success)
      return true
    } catch (e) {
      addBreadcrumbLazy('action.rejected', breadcrumb)
      toast.error(actionFailureText(e, maybeDoneText(verb, done)))
      if (!isSignedOutRejection(e)) await safeRefresh()
      return false
    } finally { setBusy(false) }
  }
  return { busy, run }
}

export default function AckChips({
  reportId, updatedAt, legacy, stage, deployment, manhour, canAck, canReopen,
}: {
  reportId: string
  /** The raw database version the viewer is looking at; handed back untouched so a changed report is refused. */
  updatedAt: string
  /** An old guard-filed report has no acknowledgements to wait for. */
  legacy: null | 'pending' | 'acknowledged'
  stage: 'initial' | 'final'
  deployment: AckInfo
  manhour: AckInfo
  canAck: Beyond12Dept[]
  canReopen: boolean
}) {
  const ack = useRunner('Acknowledge', 'acknowledged', 'beyond12:acknowledge')
  const reopen = useRunner('Reopen', 'reopened', 'beyond12:reopen')
  const [reopenOpen, setReopenOpen] = useState(false)
  const [reason, setReason] = useState('')
  const reasonTooShort = reason.length > 0 && reason.trim().length < 5

  if (legacy) {
    return (
      <div className="flex flex-wrap items-center gap-2 text-sm" data-testid="ack-chips">
        <span className="rounded-full bg-gray-100 px-3 py-1 text-gray-700">{legacy === 'acknowledged' ? 'Acknowledged (old)' : 'Old guard report'}</span>
      </div>
    )
  }

  const chip = (dept: Beyond12Dept, info: AckInfo) => (
    <span key={dept} className={`rounded-full px-3 py-1 text-sm ${info.at ? 'bg-green-100 text-green-800' : 'bg-gray-100 text-gray-600'}`}>
      {DEPT_LABEL[dept]}{' '}
      {info.at ? (
        <>✓ {info.name ? `${info.name} ` : ''}<PhtDateTime value={info.at} preset="short" /></>
      ) : stage === 'final' ? 'Pending' : 'Waits for Final'}
    </span>
  )

  return (
    <div className="space-y-3" data-testid="ack-chips">
      <div className="flex flex-wrap items-center gap-2">
        {chip('deployment', deployment)}
        {chip('manhour', manhour)}
      </div>
      {stage === 'final' && canAck.length > 0 && (
        <div className="flex flex-wrap gap-2">
          {canAck.map((dept) => (
            <Button
              key={dept} type="button" size="sm" disabled={ack.busy} className={TAP_ALWAYS}
              onClick={() => void ack.run(() => acknowledgeBeyond12(reportId, dept, updatedAt), `${DEPT_LABEL[dept]} acknowledged.`)}
            >
              {ack.busy ? 'Saving…' : `Acknowledge for ${DEPT_LABEL[dept]}`}
            </Button>
          ))}
        </div>
      )}
      {canReopen && (
        <>
          <Button type="button" size="sm" variant="outline" disabled={reopen.busy} className={TAP_ALWAYS} onClick={() => setReopenOpen(true)}>Reopen</Button>
          <ConfirmActionDialog
            open={reopenOpen} onOpenChange={setReopenOpen} title="Reopen this report?" pending={reopen.busy}
            confirmLabel="Reopen" pendingLabel="Reopening…" confirmDisabled={reason.trim().length < 5}
            description="Both acknowledgements are cleared and the supervisor can change the report again. Say why."
            onConfirm={async () => { if (await reopen.run(() => reopenBeyond12(reportId, reason), 'Report reopened.')) { setReopenOpen(false); setReason('') } }}
          >
            <Textarea
              aria-label="Reason for reopening" aria-invalid={reasonTooShort || undefined} aria-describedby={reasonTooShort ? 'beyond12-reopen-reason-note' : undefined}
              value={reason} onChange={(e) => setReason(e.target.value)} rows={3} maxLength={REASON_MAX}
              placeholder="At least 5 characters"
            />
            <p className="mt-1 text-xs text-gray-500">Saved on the report. Every supervisor and admin who can open this report will see it. Don't include personal details.</p>
            <p className="mt-1 text-xs text-gray-500" aria-live="polite">{reason.length}/{REASON_MAX}</p>
            {reasonTooShort && <p id="beyond12-reopen-reason-note" className="mt-1 text-xs text-red-600">{BEYOND_12_MESSAGES.reopenReason}</p>}
          </ConfirmActionDialog>
        </>
      )}
    </div>
  )
}
