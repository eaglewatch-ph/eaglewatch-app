'use client'

// The justification form: preset + reason (10–1000 characters). It serves three writes, told apart by `target`:
//   days     – justify (or re-justify, when returned) the selected days of ONE streak          -> submitSevenDay
//   advance  – "Request ahead": file the guard's expected day 7 on day 5 or 6                   -> submitAdvance
//   resubmit – send a returned advance request back for approval                                -> resubmitAdvance
// Days that come after an earlier justification (an extension day) start with that reason filled in; the person still confirms it.
import { useState } from 'react'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { Label } from '@/components/ui/label'
import { Textarea } from '@/components/ui/textarea'
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group'
import { PhtDate } from '@/components/datetime/PhtDate'
import { resubmitAdvance, submitAdvance, submitSevenDay } from '@/lib/seven-day/actions'
import { REASON_PRESETS, REASON_PRESET_LABELS, REASON_TEXT_MAX, REASON_TEXT_MIN, isValidReasonText } from '@/lib/seven-day/presets'
import type { SevenDayAdvance, SevenDayDay, SevenDayGroup } from '@/lib/seven-day/types'
import { isNextRedirect } from '@/lib/offline/queue-handlers'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { actionFailureText, maybeDoneText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'
import { UNSAVED_EDITS_TOAST_TEXT } from '@/lib/ui/safe-refresh'
import { TAP_MD } from '@/lib/ui/tap-target'
import { guardLabel, prefillFor, type ReasonDraft, type WriteDone } from './helpers'
import { useWriteOutcome } from './use-write-outcome'

export type SubmitTarget =
  | { kind: 'days'; group: SevenDayGroup; days: SevenDayDay[] }
  /** `latestWorkDate` = the guard's latest duty date as the SA saw it (a stale date answers "changed since you opened it"). */
  | { kind: 'advance'; guardId: string; guardName: string; latestWorkDate: string; detachmentName: string }
  | { kind: 'resubmit'; request: SevenDayAdvance }

export function SubmitDialog({ target, onClose, onDone }: { target: SubmitTarget; onClose: () => void; onDone: (done: WriteDone) => void }) {
  const { onReturnedError, safeRefresh } = useWriteOutcome()
  const initial: ReasonDraft = target.kind === 'days'
    ? prefillFor(target.group, target.days)
    : target.kind === 'resubmit' && target.request.current_submission
      ? { preset: target.request.current_submission.reason_preset, text: target.request.current_submission.reason_text }
      : { preset: '', text: '' }
  const [preset, setPreset] = useState<ReasonDraft['preset']>(initial.preset)
  const [text, setText] = useState(initial.text)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const returnNote = target.kind === 'days'
    ? target.days.find((d) => d.status === 'returned')?.current_decision?.note ?? null
    : target.kind === 'resubmit' ? target.request.current_decision?.note ?? null : null
  const len = text.trim().length
  const valid = !!preset && isValidReasonText(text)

  const guard = target.kind === 'days' ? guardLabel(target.group) : target.kind === 'advance' ? target.guardName : target.request.guard_full_name ?? '—'
  const title = target.kind === 'days'
    ? `Justify ${target.days.length} ${target.days.length === 1 ? 'day' : 'days'}`
    : target.kind === 'advance' ? 'Request approval ahead' : 'Resubmit the request'

  async function submit() {
    if (!valid || busy) return
    setBusy(true); setError(null)
    try {
      if (target.kind === 'days') {
        const r = await submitSevenDay(target.days.map((d) => d.id), target.days.map((d) => d.version), preset, text)
        if ('error' in r) return fail(r.error)
        onDone({ kind: 'days', rows: r.data })
      } else if (target.kind === 'advance') {
        const r = await submitAdvance(target.guardId, target.latestWorkDate, preset, text)
        if ('error' in r) return fail(r.error)
        onDone({ kind: 'advance', row: r.data, guardId: target.guardId })
      } else {
        const r = await resubmitAdvance(target.request.id, target.request.version, preset, text)
        if ('error' in r) return fail(r.error)
        onDone({ kind: 'advance', row: r.data, guardId: target.request.guard_id })
      }
      onClose()
    } catch (e) {
      if (isNextRedirect(e)) return
      addBreadcrumbLazy('action.rejected', `seven-day:${target.kind}`)
      // The call rejected, so the write may have landed: one probed refresh, and the dialog stays open with the typed reason.
      setError(actionFailureText(e, maybeDoneText('Save', 'saved')))
      setBusy(false)
      if (!isSignedOutRejection(e)) void safeRefresh({ message: UNSAVED_EDITS_TOAST_TEXT })
    }
  }

  function fail(message: string) {
    setBusy(false)
    if (onReturnedError(message)) onClose()
    else setError(message)
  }

  return (
    <Dialog open onOpenChange={(o) => { if (!o && !busy) onClose() }}>
      <DialogContent
        className="sm:max-w-lg"
        onInteractOutside={(e) => { if (busy) e.preventDefault() }}
        onEscapeKeyDown={(e) => { if (busy) e.preventDefault() }}
      >
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription className="break-words">
            {guard}
            {target.kind === 'days' && (
              <>
                {' · '}
                <PhtDate ymd={target.days[0].work_date} />
                {target.days.length > 1 && <> to <PhtDate ymd={target.days[target.days.length - 1].work_date} /></>}
              </>
            )}
            {target.kind === 'advance' && <> · day 7 is expected after <PhtDate ymd={target.latestWorkDate} /> · {target.detachmentName}</>}
            {target.kind === 'resubmit' && <> · day 7 expected <PhtDate ymd={target.request.expected_date} /></>}
          </DialogDescription>
        </DialogHeader>

        {returnNote && (
          <p data-testid="return-note" className="rounded-md bg-warning-bg px-3 py-2 text-sm text-warning-fg break-words">
            Returned: {returnNote}
          </p>
        )}

        <fieldset className="grid gap-2" disabled={busy}>
          <legend className="mb-1 text-sm font-medium">Why was this duty needed?</legend>
          <RadioGroup value={preset} onValueChange={(v) => setPreset(v as ReasonDraft['preset'])} aria-label="Reason preset">
            {REASON_PRESETS.map((p) => (
              <Label key={p} htmlFor={`seven-day-preset-${p}`} className={`${TAP_MD} cursor-pointer gap-3 font-normal`}>
                <RadioGroupItem value={p} id={`seven-day-preset-${p}`} />
                {REASON_PRESET_LABELS[p]}
              </Label>
            ))}
          </RadioGroup>
        </fieldset>

        <div className="grid gap-1.5">
          <Label htmlFor="seven-day-reason" className="text-sm">Reason</Label>
          <Textarea
            id="seven-day-reason"
            value={text}
            onChange={(e) => setText(e.target.value)}
            rows={4}
            maxLength={REASON_TEXT_MAX + 200}
            disabled={busy}
            aria-invalid={len > 0 && !isValidReasonText(text)}
            aria-describedby="seven-day-reason-count"
          />
          <p id="seven-day-reason-count" className={`text-xs ${len > 0 && !isValidReasonText(text) ? 'text-danger-fg' : 'text-muted-foreground'}`}>
            {len}/{REASON_TEXT_MAX} characters (at least {REASON_TEXT_MIN})
          </p>
        </div>

        {error && <p role="alert" className="text-sm text-danger-fg break-words">{error}</p>}

        <DialogFooter>
          <Button type="button" variant="outline" className={TAP_MD} onClick={onClose} disabled={busy}>Cancel</Button>
          <Button type="button" className={TAP_MD} onClick={submit} disabled={busy || !valid}>
            {busy ? 'Saving…' : target.kind === 'resubmit' ? 'Resubmit' : 'Submit'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
