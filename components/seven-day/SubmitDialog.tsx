'use client'

// The reason form: six reasons, plus words where the reason needs them. It serves three writes, told apart by `target`:
//   cases    – give or fix the reason of one or several cases (frozen when the form opened)   -> submitSevenDayCases, through `onFile`
//   advance  – "Request ahead": file the guard's expected day 7 on day 5 or 6                -> submitAdvance
//   resubmit – send a returned advance request back for approval                             -> resubmitAdvance
// One case starts with its last reason filled in; the person still confirms it. A `cases` form whose days all wait for approval CHANGES their
// reason: it starts from the one it replaces, and leaves out the days that already say what the form says.
import { useEffect, useRef, useState } from 'react'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Label } from '@/components/ui/label'
import { Textarea } from '@/components/ui/textarea'
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group'
import { PhtDate } from '@/components/datetime/PhtDate'
import { resubmitAdvance, submitAdvance } from '@/lib/seven-day/actions'
import { REASON_PRESETS, REASON_PRESET_LABELS, REASON_TEXT_MAX, asksForReliever, needsTypedReason, reasonTextLength, reasonTextToStore, reasonWords } from '@/lib/seven-day/presets'
import type { SevenDayAdvance, SevenDayDay, SevenDaySubmission } from '@/lib/seven-day/types'
import { isNextRedirect } from '@/lib/offline/queue-handlers'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { actionFailureText, maybeDoneText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'
import { UNSAVED_EDITS_TOAST_TEXT } from '@/lib/ui/safe-refresh'
import { TAP_MD } from '@/lib/ui/tap-target'
import { draftFrom, guardLabel, type ReasonDraft, type WriteDone } from './helpers'
import { useWriteOutcome } from './use-write-outcome'
import { CaseDays } from './duty/CaseDays'
import { countWords, newestReason, returnNotes, sameReason, type ToDoCase } from './duty/model'
import type { FileItem, FileResult } from './duty/use-file-reasons'

export type SubmitTarget =
  /** `unticked` = days of a single case the form starts without (outside the chosen store or SA); they can be ticked by hand.
   *  `startWith` = the reason a single case's form falls back on, already limited to the chosen store and SA. */
  | { kind: 'cases'; items: ToDoCase[]; unticked?: string[]; startWith: SevenDaySubmission | null }
  /** `latestWorkDate` = the guard's latest duty date as the SA saw it (a stale date answers "changed since you opened it"). */
  | { kind: 'advance'; guardId: string; guardName: string; latestWorkDate: string; detachmentName: string }
  | { kind: 'resubmit'; request: SevenDayAdvance }

const sitesOf = (c: ToDoCase) => [...new Set(c.days.map((d) => d.detachment_name ?? '—'))].join(', ')
const isChange = (c: ToDoCase) => c.days.every((d) => d.status === 'for_approval')

function initialDraft(target: SubmitTarget): ReasonDraft {
  if (target.kind === 'resubmit') return draftFrom(target.request.current_submission)
  if (target.kind !== 'cases' || target.items.length !== 1) return draftFrom(null)
  const [item] = target.items
  // Only the days that start ticked: another site's words must not be sent for them. None ticked = nothing to start from.
  const ticked = item.days.filter((d) => !target.unticked?.includes(d.id))
  // A change starts from the reason it replaces, never from `startWith`, which may come from a newer approved day.
  if (isChange(item)) return draftFrom(newestReason(ticked))
  return draftFrom(ticked.length ? newestReason(ticked.filter((d) => d.status === 'returned')) ?? target.startWith : null)
}

export function SubmitDialog({ target, sending, onFile, onClose, onDone }: {
  target: SubmitTarget
  /** Another send of reasons is under way. */
  sending: boolean
  onFile: (items: FileItem[]) => Promise<FileResult>
  onClose: () => void
  onDone: (done: WriteDone) => void
}) {
  const { onReturnedError, safeRefresh } = useWriteOutcome()
  const [initial] = useState(() => initialDraft(target))
  const [preset, setPreset] = useState<ReasonDraft['preset']>(initial.preset)
  const [text, setText] = useState(initial.text)
  const [asked, setAsked] = useState(initial.asked)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const only = target.kind === 'cases' && target.items.length === 1 ? target.items[0] : null
  const unticked = target.kind === 'cases' ? target.unticked ?? [] : []
  const [dropped, setDropped] = useState<ReadonlySet<string>>(() => new Set(unticked))

  // A reason that needs words, or the reliever question, was just picked: on a phone it and Send are below the fold. Focus stays put, so no keyboard pops up.
  const picked = useRef(false)
  const wordsBox = useRef<HTMLDivElement>(null)
  const askedBox = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!picked.current || !preset) return
    const box = asksForReliever(preset) ? askedBox : needsTypedReason(preset) ? wordsBox : null
    box?.current?.scrollIntoView?.({ block: 'start' })
  }, [preset])

  const notes = only ? returnNotes(only.days.filter((d) => !dropped.has(d.id))).map((n) => n.note) :target.kind === 'resubmit' && target.request.current_decision?.note ? [target.request.current_decision.note] : []
  const len = reasonTextLength(text)
  const required = !!preset && needsTypedReason(preset)
  const badText = len > 0 && (len < 10 || len > REASON_TEXT_MAX)
  // Days at more than one site: each box then names its own, or the person cannot tell which day they are leaving out.
  const severalSites = !!only && new Set(only.days.map((d) => d.detachment_id)).size > 1
  const change = !!only && isChange(only)
  // Several reasons among the listed days: each box then names the one a tick would replace.
  const mixed = change && only.days.some((d) => !sameReason(d.current_submission, only.days[0].current_submission))
  const stored = preset ? reasonTextToStore(preset, text) : null
  // The pick is kept while another reason is selected, and sent only with the reason that asks.
  const asks = asksForReliever(preset)
  const answer = asks ? asked : null
  // A change leaves out a day that already says this: filing it again would put the sender's name on it and tell the approvers twice.
  const stands = (d: SevenDayDay) => change && !!preset && stored !== null && sameReason(d.current_submission, { reason_preset: preset, reason_text: stored, reliever_asked: answer })
  const daysToSend = (c: ToDoCase) => c.days.filter((d) => !dropped.has(d.id) && !stands(d))
  const valid = stored !== null && !(asks && asked === null) && !(only && daysToSend(only).length === 0)
  // A send of reasons under way locks this form's Send only when it sends reasons too.
  const off = busy || (target.kind === 'cases' && sending)

  const title = target.kind === 'cases'
    ? only ? guardLabel(only.group) : `Reason for ${countWords(target.items)}`
    : target.kind === 'advance' ? 'Request approval ahead' : 'Resubmit the request'

  async function submit() {
    if (!valid || off || !preset) return
    setBusy(true); setError(null)
    if (target.kind === 'cases') {
      // The hook reads the answer and handles a failed call; the form only stays open or closes.
      const r = await onFile(target.items.map((c) => ({ case: c, days: daysToSend(c), preset, text, asked: answer })))
      if (r && 'ok' in r) return onClose()
      setBusy(false)
      if (r) setError(r.error)
      return
    }
    try {
      if (target.kind === 'advance') {
        const r = await submitAdvance(target.guardId, target.latestWorkDate, preset, text, answer)
        if ('error' in r) return fail(r.error)
        onDone({ kind: 'advance', row: r.data, guardId: target.guardId })
      } else {
        const r = await resubmitAdvance(target.request.id, target.request.version, preset, text, answer)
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
        className="max-h-[90dvh] overflow-y-auto sm:max-w-lg"
        onInteractOutside={(e) => { if (busy) e.preventDefault() }}
        onEscapeKeyDown={(e) => { if (busy) e.preventDefault() }}
      >
        <DialogHeader>
          <DialogTitle className="break-words">{title}</DialogTitle>
          <DialogDescription asChild>
            <div className="break-words">
              {target.kind === 'cases' && (only
                ? <p>{sitesOf(only)} · <CaseDays days={only.days} /></p>
                : <ul className="max-h-[25dvh] space-y-1 overflow-y-auto text-left">{target.items.map((c) => <li key={c.key}>{guardLabel(c.group)}, {sitesOf(c)} · <CaseDays days={c.days} /></li>)}</ul>)}
              {target.kind === 'advance' && <p>{target.guardName} · day 7 is expected after <PhtDate ymd={target.latestWorkDate} /> · {target.detachmentName}</p>}
              {target.kind === 'resubmit' && <p>{target.request.guard_full_name ?? '—'} · day 7 expected <PhtDate ymd={target.request.expected_date} /></p>}
            </div>
          </DialogDescription>
        </DialogHeader>

        {notes.map((n) => (
          <p key={n} data-testid="return-note" className="rounded-md bg-warning-bg px-3 py-2 text-sm text-warning-fg break-words">
            Returned: {n}
          </p>
        ))}

        {change && <p className="text-sm text-muted-foreground">This replaces the reason already sent. The old one stays in History.</p>}

        {only && (only.days.length > 1 || unticked.length > 0) && (
          <fieldset className="grid gap-1" disabled={off}>
            <legend className="mb-1 text-sm font-medium">Which days?</legend>
            {only.days.map((d) => (
              <Label key={d.id} htmlFor={`seven-day-day-${d.id}`} className={`${TAP_MD} cursor-pointer gap-3 font-normal`}>
                <Checkbox
                  id={`seven-day-day-${d.id}`} checked={!dropped.has(d.id)}
                  onCheckedChange={() => setDropped((s) => { const n = new Set(s); if (n.has(d.id)) n.delete(d.id); else n.add(d.id); return n })}
                />
                <span className="min-w-0 break-words">
                  <CaseDays days={[d]} />{severalSites && <>, {d.detachment_name ?? '—'}</>}
                  {mixed && d.current_submission && <>: {reasonWords(d.current_submission)}</>}
                </span>
              </Label>
            ))}
          </fieldset>
        )}

        <fieldset className="grid gap-2" disabled={off}>
          <legend className="mb-1 text-sm font-medium">Why was this duty needed?</legend>
          <RadioGroup value={preset} onValueChange={(v) => { picked.current = true; setPreset(v as ReasonDraft['preset']) }} aria-label="Reason preset">
            {REASON_PRESETS.map((p) => (
              <Label key={p} htmlFor={`seven-day-preset-${p}`} className={`${TAP_MD} cursor-pointer gap-3 font-normal`}>
                <RadioGroupItem value={p} id={`seven-day-preset-${p}`} />
                {REASON_PRESET_LABELS[p]}
              </Label>
            ))}
          </RadioGroup>
        </fieldset>

        {asks && (
          <div ref={askedBox}>
            <fieldset className="grid gap-2" disabled={off}>
              <legend className="mb-1 text-sm font-medium">Did you ask for a reliever? (required)</legend>
              <RadioGroup value={asked === null ? '' : asked ? 'yes' : 'no'} onValueChange={(v) => setAsked(v === 'yes')} aria-label="Asked for a reliever">
                {(['yes', 'no'] as const).map((v) => (
                  <Label key={v} htmlFor={`seven-day-asked-${v}`} className={`${TAP_MD} cursor-pointer gap-3 font-normal`}>
                    <RadioGroupItem value={v} id={`seven-day-asked-${v}`} />
                    {v === 'yes' ? 'Yes' : 'No'}
                  </Label>
                ))}
              </RadioGroup>
            </fieldset>
          </div>
        )}

        <div ref={wordsBox} className="grid gap-1.5">
          <Label htmlFor="seven-day-reason" className="text-sm">{required ? 'What happened? (required, at least 10 letters)' : 'Details (optional)'}</Label>
          <Textarea
            id="seven-day-reason"
            value={text}
            onChange={(e) => setText(e.target.value)}
            rows={3}
            disabled={off}
            aria-invalid={badText}
            aria-describedby={badText ? 'seven-day-reason-error' : undefined}
          />
          {badText && (
            <p id="seven-day-reason-error" className="text-xs text-danger-fg">
              {len > REASON_TEXT_MAX ? `At most ${REASON_TEXT_MAX} letters.` : required ? 'Write at least 10 letters.' : 'Write at least 10 letters, or leave it empty.'}
            </p>
          )}
        </div>

        {error && <p role="alert" className="text-sm text-danger-fg break-words">{error}</p>}

        <DialogFooter>
          <Button type="button" variant="outline" className={TAP_MD} onClick={onClose} disabled={busy}>Cancel</Button>
          <Button type="button" className={TAP_MD} onClick={submit} disabled={off || !valid}>
            {busy ? 'Sending…' : target.kind === 'cases' ? 'Send' : target.kind === 'resubmit' ? 'Resubmit' : 'Submit'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
