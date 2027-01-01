'use client'

import { useActionState, useEffect, useId, useRef, useState } from 'react'
import { Card, CardContent } from '@/components/ui/card'
import { Button } from '@/components/ui/button'
import { Label } from '@/components/ui/label'
import { Textarea } from '@/components/ui/textarea'
import { Input } from '@/components/ui/input'
import SectionHeading from '@/components/reports/SectionHeading'
import IncidentClassificationSelect from '@/components/reports/IncidentClassificationSelect'
import { resubmitGuardUIR } from '../actions'
import type { GuardUIR } from '@/types/reports'
import type { RiskCategory } from '@/types/reports'
import RestoredDraftBanner from '@/components/forms/RestoredDraftBanner'
import { useNativeDraft } from '@/lib/forms/use-native-draft'
import { draftKey } from '@/lib/forms/draft-storage'
import { splitLocalDateTime, joinLocalDateTime } from '@/lib/datetime/split-local'
import { isoToPhtLocal } from '@/lib/datetime/pht'
import { TAP_ALWAYS } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { useFilingReview } from '@/components/reports/ai-grammar/useFilingReview'
import { useFilingFormAction } from '@/components/reports/ai-grammar/useFilingFormAction'
import { formDataSegments, UIR_FILING_FIELDS } from '@/lib/ai-grammar/filing-normalise'
import { useIncidentDateQuestion, IncidentDateHint } from '@/components/reports/uir/useIncidentDateQuestion'
import { useNarrativeForm, NarrativeConflictNotice, NarrativeStaleDraft } from '@/components/reports/narrative-form'
import { UIR_NARRATIVE_FIELDS, pickNarrativeValues } from '@/lib/reports/narrative-fields'

type Props = { uir: GuardUIR; userId: string }

/** Checkbox row whose full padded label is the tap target — copied from the
 * CheckRow pattern in SAInspectionSPForm.tsx. Takes `defaultChecked` (this
 * form seeds from server-loaded `uir.*` values) and manages its own state
 * from there so form semantics — same `name`, same initial checked value —
 * are unchanged; the real checkbox stays in the form (`sr-only`) so
 * `formData.get(name)` still posts it. */
function CheckRow({ name, label, defaultChecked }: { name: string; label: string; defaultChecked: boolean }) {
  const [checked, setChecked] = useState(defaultChecked)
  return (
    <label className={`flex items-center gap-3 px-4 py-3 rounded-xl cursor-pointer transition-colors border ${
      checked ? 'bg-green-50 border-green-200 text-green-800' : 'bg-gray-50 border-gray-200 text-gray-700'
    }`}>
      <input type="checkbox" name={name} checked={checked}
        onChange={(e) => setChecked(e.target.checked)} className="sr-only" />
      <span className={`flex-shrink-0 w-5 h-5 rounded border-2 flex items-center justify-center transition-colors ${
        checked ? 'bg-green-500 border-green-500' : 'border-gray-300 bg-white'
      }`}>
        {checked && (
          <svg className="w-3 h-3 text-white" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={3}>
            <path strokeLinecap="round" strokeLinejoin="round" d="M5 13l4 4L19 7" />
          </svg>
        )}
      </span>
      <span className="text-sm font-medium">{label}</span>
    </label>
  )
}

export default function GuardUirReviseForm({ uir, userId }: Props) {
  const [state, formAction, pending] = useActionState(resubmitGuardUIR.bind(null, uir.id), {})
  const filing = useFilingReview({ kind: 'uir', surface: 'uir-resubmit' })
  const formRef = useRef<HTMLFormElement>(null)
  const { date: initDay, time: initTime } = splitLocalDateTime(isoToPhtLocal(uir.incident_date))
  const [incidentDay, setIncidentDay] = useState(initDay)
  const [incidentTime, setIncidentTime] = useState(initTime)
  const dateQuestion = useIncidentDateQuestion('edit')
  const dateHintId = useId()
  // The step runs between Resubmit and the action. The baseline is the narrative snapshot — exactly what
  // buildNarrativePatch compares against — so the checked segments are exactly the fields the server will write.
  // Declared BEFORE the narrative form so its busy state can lock the textareas: from the moment the FormData is captured
  // (kinds read, check, review, dispatch) anything typed would be overwritten by the saved text on success.
  const { reset: resetFiling } = filing           // a bare method reference: the effect below must not depend on the whole hook object
  const { onSubmit, busy, filingBusy } = useFilingFormAction({
    filing, formAction, pending,
    buildInput: (fd) => ({
      context: { reportId: uir.id },
      segments: formDataSegments(fd, UIR_FILING_FIELDS, narrative.snapshot.values),
    }),
    // Against the ORIGINAL filing (never "now"): a revision made a day later is not a wrong date (#395).
    beforeReview: (fd) => dateQuestion.ask({ fd, timeTyped: incidentTime, filedAtIso: uir.filed_at ?? uir.created_at, setDay: setIncidentDay }),
  })
  const narrative = useNarrativeForm({
    fields: UIR_NARRATIVE_FIELDS,
    initial: { rev: uir.narrative_rev, values: pickNarrativeValues(uir, UIR_NARRATIVE_FIELDS) },
    saveState: state,
    pending: busy,                                // read-only from capture to completion (also while the form is hidden for the step)
    draftKey: `${draftKey('guard-uir-revise', userId, uir.id)}:narrative`,
    legacyDraftKey: draftKey('guard-uir-revise', userId, uir.id),
  })
  // Draft auto-save (PWA PR4). Keyed by record id — separate drafts per UIR.
  // Narrative fields are excluded here — the helper above owns their draft —
  // and the whole hook pauses when recovery could not be persisted, so its
  // autosave can't strip an old envelope that still holds the only copy.
  const { restoredAt, discard, clear, flush: flushDraft } = useNativeDraft(formRef, {
    storageKey: draftKey('guard-uir-revise', userId, uir.id),
    exclude: [...UIR_NARRATIVE_FIELDS],
    enabled: !narrative.storageDegraded,
  })
  // resubmitGuardUIR signals success client-side (no redirect) — that is the
  // server-truthful signal to drop the draft. The helper discards its own
  // narrative draft on success internally. Depends on `state` (a new object per result), not `state.success`
  // (stays true): every success is a finished filing, so the next attempt gets a new token. The narrative
  // helper has already adopted the saved text as the new baseline, so a second submit never re-sends the stale original.
  useEffect(() => {
    if (state.success) { clear(); resetFiling() }
  }, [state, clear, resetFiling])

  return (
    <>
    <form ref={formRef}
      // Write a pending debounced draft edit BEFORE the submit locks the fieldset: FormData omits disabled controls, so a timer firing after the lock would see a pristine form and skip the write.
      onSubmit={(e) => { flushDraft(true); return onSubmit(e) }}
      className={cn('space-y-4', dateQuestion.active && 'hidden', filing.active && 'hidden')}>
      {narrative.baseInputs}
      {state.error && (
        <div className="bg-red-50 border border-red-200 rounded-md p-3 text-sm text-red-700">{('message' in state && state.message) || state.error}</div>
      )}
      {state.success && (
        <div className="bg-green-50 border border-green-200 rounded-md p-3 text-sm text-green-700">Resubmitted successfully.</div>
      )}
      {/* Every field is locked from the moment Resubmit captures the FormData until the save finishes (kinds read, check, review,
          action): on success the form unmounts, so anything typed in that window would be lost. The submit button is outside the
          fieldset, so native validation still runs at click time; the FormData is built before the lock and a failed save unlocks it. */}
      <fieldset disabled={busy} className="min-w-0 border-0 p-0 m-0 space-y-4">
      {restoredAt !== null && (
        <RestoredDraftBanner
          savedAt={restoredAt}
          onDiscard={() => { discard(); narrative.discardDraft() }}
        />
      )}
      <NarrativeConflictNotice form={narrative} />
      <NarrativeStaleDraft form={narrative} />

      <Card>
        <CardContent className="pt-4 space-y-4">
          <SectionHeading title="Incident Classification" />
          <div>
            <Label htmlFor="incident_date_day">Date &amp; Time</Label>
            <input type="hidden" name="incident_date" value={joinLocalDateTime(incidentDay, incidentTime)} />
            <div className="grid grid-cols-2 gap-2 mt-1">
              <Input
                id="incident_date_day"
                type="date"
                value={incidentDay}
                onChange={(e) => setIncidentDay(e.target.value)}
                aria-describedby={dateHintId}
                className={TAP_ALWAYS}
              />
              <Input
                type="time"
                value={incidentTime}
                onChange={(e) => setIncidentTime(e.target.value)}
                className={TAP_ALWAYS}
              />
            </div>
            <IncidentDateHint id={dateHintId} />
          </div>
          <IncidentClassificationSelect
            defaultCategory={uir.risk_category as RiskCategory ?? undefined}
            defaultType={uir.incident_type ?? undefined}
          />
        </CardContent>
      </Card>

      <Card>
        <CardContent className="pt-4 space-y-4">
          <SectionHeading title="5W + H" />
          {(['who', 'what', 'when', 'where', 'why', 'how'] as const).map((w) => (
            <div key={w}>
              <Label htmlFor={`${w}_text`} className="capitalize">
                {w} <span className="text-red-500">*</span>
              </Label>
              <Textarea id={`${w}_text`} required className="mt-1"
                {...(w === 'when' ? { name: 'when_text', defaultValue: uir.when_text ?? '' } : narrative.field(`${w}_text` as const))} />
            </div>
          ))}
        </CardContent>
      </Card>

      <Card>
        <CardContent className="pt-4 space-y-4">
          <SectionHeading title="Response" />
          <div>
            <Label htmlFor="actions_taken">Actions Taken</Label>
            <Textarea id="actions_taken" className="mt-1" {...narrative.field('actions_taken')} />
          </div>
          <div className="flex flex-col gap-2">
            <CheckRow name="agency_notified" label="Agency was notified" defaultChecked={uir.agency_notified} />
            <CheckRow name="guard_controllable" label="Guard-controllable" defaultChecked={!!uir.guard_controllable} />
          </div>
        </CardContent>
      </Card>
      </fieldset>

      <Button type="submit" disabled={busy} className={`w-full ${TAP_ALWAYS}`}>
        {pending || (filingBusy && !filing.active) ? 'Resubmitting…' : filing.active ? 'Checking…' : 'Resubmit for SA Review'}
      </Button>
    </form>
    {dateQuestion.step}
    {filing.step}
    </>
  )
}
