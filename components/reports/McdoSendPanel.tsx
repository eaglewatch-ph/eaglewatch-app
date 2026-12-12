'use client'

// The "McDo form" block of the UIR detail sheet (plan Task 11): delivery state, receipt, sent time, the exact payload
// of the sent attempt, mapping version, every attempt (test sends labelled, never "Sent to McDo") and the event trail,
// plus the row actions that apply to the current state. Data comes from the `loadMcdoPanel` server action.
import { useCallback, useEffect, useState, useTransition } from 'react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import ConfirmActionDialog from '@/components/ConfirmActionDialog'
import McdoSendChip from '@/components/reports/McdoSendChip'
import { PhtDateTime } from '@/components/datetime/PhtDateTime'
import { TAP_ALWAYS } from '@/lib/ui/tap-target'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { isNextRedirect } from '@/lib/offline/queue-handlers'
import { failedText, loadFailedText, actionFailureText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'
import { noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import type { AttemptOutcome, AttemptPhase, FormTarget, HoldReason, SendEventSource, SendState } from '@/lib/mcdo-form/types'
import {
  loadMcdoPanel,
  sendAnyway,
  retrySend,
  resolveUncertain,
  clearDuplicate,
  sendWithoutTidy,
} from '@/app/dashboard/reports/securityassistant/uir/mcdo/actions'

export type McdoPanelData = {
  state: SendState
  holdReasons: HoldReason[]
  editedAfterSend: boolean
  ineligibleAfterSend: boolean
  lane: string
  mappingVersion: number | null
  sentAt: string | null
  responseId: string | null
  isRepeat: boolean
  receipt: { responseId: string; source: string; createdAt: string } | null
  /** Exact answers of the sent attempt, question title -> answer; null when nothing was sent. */
  sentPayload: Array<{ question: string; answer: string }> | null
  attempts: Array<{
    id: string
    target: FormTarget
    phase: AttemptPhase
    outcome: AttemptOutcome | null
    httpStatus: number | null
    startedAt: string
    responseId: string | null
  }>
  events: Array<{ id: number; fromState: SendState | null; toState: SendState; source: SendEventSource; createdAt: string }>
}

export const TEST_SEND_LABEL = "Test send — not in McDo's form"

/** One attempt line. A test attempt never reads as "Sent to McDo": it is always the test-send label. */
export function attemptLabel(a: Pick<McdoPanelData['attempts'][number], 'target' | 'phase' | 'outcome'>): string {
  if (a.target === 'test') return TEST_SEND_LABEL
  if (a.phase === 'dispatching') return 'Sending'
  if (a.phase === 'abandoned') return 'Abandoned — outcome unknown'
  switch (a.outcome) {
    case 'sent': return 'Sent to McDo'
    case 'rejected': return 'Rejected by McDo'
    case 'throttled': return 'Throttled — retried later'
    case 'uncertain': return 'Uncertain — check'
    default: return 'Replied'
  }
}

export function McdoPanelView({ data }: { data: McdoPanelData }) {
  return (
    <div className="space-y-3 text-sm" data-testid="mcdo-panel">
      <div className="flex flex-wrap items-center gap-2">
        <McdoSendChip data={{ state: data.state, holdReasons: data.holdReasons, editedAfterSend: data.editedAfterSend, ineligibleAfterSend: data.ineligibleAfterSend }} />
        {data.editedAfterSend && <span className="text-xs text-amber-700">edited after sending</span>}
        {data.ineligibleAfterSend && <span className="text-xs text-amber-700">no longer approved after sending</span>}
      </div>
      <dl className="grid grid-cols-[120px_1fr] gap-x-3 gap-y-1">
        <dt className="text-[11px] uppercase tracking-wide text-gray-500">Lane</dt>
        <dd>{data.lane === 'new' ? 'New' : 'Backlog'}</dd>
        {data.sentAt && (
          <>
            <dt className="text-[11px] uppercase tracking-wide text-gray-500">Sent</dt>
            <dd><PhtDateTime value={data.sentAt} preset="medium" /></dd>
          </>
        )}
        {data.receipt && (
          <>
            <dt className="text-[11px] uppercase tracking-wide text-gray-500">Receipt</dt>
            <dd>McDo response {data.receipt.responseId} ({data.receipt.source})</dd>
          </>
        )}
        {data.mappingVersion !== null && (
          <>
            <dt className="text-[11px] uppercase tracking-wide text-gray-500">Mapping</dt>
            <dd>Version {data.mappingVersion}</dd>
          </>
        )}
      </dl>
      {data.sentPayload && (
        <details>
          <summary className="cursor-pointer text-xs font-medium text-gray-700">Exact answers sent to McDo</summary>
          <dl className="mt-1 grid grid-cols-[160px_1fr] gap-x-3 gap-y-1 text-xs">
            {data.sentPayload.map((p) => (
              <div key={p.question} className="contents">
                <dt className="text-gray-500">{p.question}</dt>
                <dd className="whitespace-pre-wrap break-words">{p.answer}</dd>
              </div>
            ))}
          </dl>
        </details>
      )}
      {data.attempts.length > 0 && (
        <div>
          <p className="text-xs font-medium text-gray-700">Attempts</p>
          <ul className="mt-1 space-y-0.5 text-xs text-gray-700">
            {data.attempts.map((a) => (
              <li key={a.id}>
                {attemptLabel(a)}
                {a.httpStatus ? ` (HTTP ${a.httpStatus})` : ''} · <PhtDateTime value={a.startedAt} preset="medium" />
              </li>
            ))}
          </ul>
        </div>
      )}
      {data.events.length > 0 && (
        <div>
          <p className="text-xs font-medium text-gray-700">History</p>
          <ul className="mt-1 space-y-0.5 text-xs text-gray-600">
            {data.events.map((e) => (
              <li key={e.id}>
                {e.fromState ? `${e.fromState} → ` : ''}{e.toState} ({e.source}) · <PhtDateTime value={e.createdAt} preset="medium" />
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  )
}

type Pending =
  | { kind: 'send_anyway' }
  | { kind: 'retry' }
  | { kind: 'sent' }
  | { kind: 'not_sent' }
  | { kind: 'clear_duplicate' }
  | { kind: 'no_tidy' }

const DIALOG: Record<Pending['kind'], { title: string; description: string; confirm: string }> = {
  send_anyway: { title: 'Send this repeat anyway?', description: 'It will be queued for McDo even though an earlier report of the same kind is already in the chain.', confirm: 'Send anyway' },
  retry: { title: 'Retry sending?', description: 'The report goes back to the start of the line (the AI tidy-up runs again).', confirm: 'Retry' },
  sent: { title: 'Mark as sent?', description: 'Only do this after finding the report in McDo\'s form results. Enter the response number shown there.', confirm: 'Mark as sent' },
  not_sent: { title: 'Mark as not sent?', description: 'You checked McDo\'s form results and the report is not there. It goes back to the start of the line and will be sent again.', confirm: 'Not sent — requeue' },
  clear_duplicate: { title: 'Clear the duplicate mark?', description: 'The report will be sent to McDo again. Say why it is not a duplicate.', confirm: 'Clear and requeue' },
  no_tidy: { title: 'Send without AI tidy-up?', description: 'The text goes to McDo exactly as written. Say why.', confirm: 'Send without tidy-up' },
}

export default function McdoSendPanel({ uirId, isAdmin, canEdit }: { uirId: string; isAdmin: boolean; canEdit: boolean }) {
  const safeRefresh = useSafeRefresh()
  const [data, setData] = useState<McdoPanelData | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const [pending, setPending] = useState<Pending | null>(null)
  const [text, setText] = useState('')
  const [busy, startTransition] = useTransition()

  const load = useCallback(async () => {
    try {
      const r = await loadMcdoPanel(uirId)
      if ('error' in r) { setError(r.error); setData(null) } else { setError(null); setData(r.data) }
    } catch (e) {
      if (isNextRedirect(e)) return
      addBreadcrumbLazy('action.rejected', 'mcdo-panel:load')
      setError(actionFailureText(e, loadFailedText('the McDo status')))
    } finally {
      setLoading(false)
    }
  }, [uirId])

  useEffect(() => { void load() }, [load])

  if (loading) return <p className="text-xs text-gray-500">Loading McDo status…</p>
  if (error) return <p className="text-xs text-red-600">{error}</p>
  if (!data) return <p className="text-xs text-gray-500">This report is not in the McDo sending list.</p>

  const aiFailedOnly = data.state === 'held' && data.holdReasons.length === 1 && data.holdReasons[0] === 'ai_failed'
  const buttons: Array<{ kind: Pending['kind']; label: string }> = []
  if (canEdit && data.state === 'skipped_repeat' && data.isRepeat) buttons.push({ kind: 'send_anyway', label: 'Send anyway' })
  if (isAdmin && canEdit) {
    if (data.state === 'failed') buttons.push({ kind: 'retry', label: 'Retry' })
    if (data.state === 'uncertain') {
      buttons.push({ kind: 'sent', label: 'Mark as sent…' }, { kind: 'not_sent', label: 'Not sent — requeue' })
    }
    if (data.state === 'skipped_duplicate') buttons.push({ kind: 'clear_duplicate', label: 'Clear duplicate…' })
    if (aiFailedOnly) buttons.push({ kind: 'no_tidy', label: 'Send without tidy-up…' })
  }
  const needsText = pending ? pending.kind === 'sent' || pending.kind === 'clear_duplicate' || pending.kind === 'no_tidy' : false

  const run = () => {
    if (!pending) return
    const current = pending
    const value = text.trim()
    startTransition(async () => {
      try {
        const r =
          current.kind === 'send_anyway' ? await sendAnyway(uirId)
          : current.kind === 'retry' ? await retrySend(uirId)
          : current.kind === 'sent' ? await resolveUncertain(uirId, { kind: 'sent', responseId: value })
          // Bound to the latest real attempt this sheet showed (attempts are newest first; test sends never count), like the bulk bar and the Uncertain
          // list: a newer attempt that landed since makes the answer stale (the shared "changed" message) instead of requeueing an attempt nobody checked (#2656).
          : current.kind === 'not_sent' ? await resolveUncertain(uirId, { kind: 'not_sent', attemptId: data.attempts.find((a) => a.target === 'mcdo')?.id ?? null })
          : current.kind === 'clear_duplicate' ? await clearDuplicate(uirId, value)
          : await sendWithoutTidy(uirId, value)
        // A returned result proves the server answered; a refresh owed from an earlier rejection still has to run after a returned error (h34).
        const owed = noteServerReached()
        if ('error' in r) {
          if (owed) void safeRefresh()
          toast.error(r.error)
        } else {
          toast.success('Saved.')
          setPending(null)
          setText('')
          await load()
        }
      } catch (e) {
        if (isNextRedirect(e)) return
        addBreadcrumbLazy('action.rejected', `mcdo-panel:${current.kind}`)
        toast.error(actionFailureText(e, failedText('Saving')))
        if (!isSignedOutRejection(e)) void safeRefresh()
      }
    })
  }

  return (
    <div className="space-y-3">
      <McdoPanelView data={data} />
      {buttons.length > 0 && (
        <div className="flex flex-wrap gap-2">
          {buttons.map((b) => (
            <Button key={b.kind} type="button" size="sm" variant="outline" className={TAP_ALWAYS} onClick={() => { setText(''); setPending({ kind: b.kind }) }}>
              {b.label}
            </Button>
          ))}
        </div>
      )}
      {pending && (
        <ConfirmActionDialog
          open
          onOpenChange={(o) => { if (!o && !busy) setPending(null) }}
          title={DIALOG[pending.kind].title}
          description={
            <span className="block space-y-2">
              <span className="block">{DIALOG[pending.kind].description}</span>
              {needsText && (
                <Input
                  className={TAP_ALWAYS}
                  value={text}
                  onChange={(e) => setText(e.target.value)}
                  placeholder={pending.kind === 'sent' ? 'McDo response number' : 'Reason'}
                  aria-label={pending.kind === 'sent' ? 'McDo response number' : 'Reason'}
                  maxLength={300}
                />
              )}
            </span>
          }
          confirmLabel={DIALOG[pending.kind].confirm}
          pendingLabel="Saving…"
          pending={busy}
          onConfirm={run}
        />
      )}
    </div>
  )
}
