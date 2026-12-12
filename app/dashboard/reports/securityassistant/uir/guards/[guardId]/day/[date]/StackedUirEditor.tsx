'use client'

import { startTransition, useState, useActionState } from 'react'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Button } from '@/components/ui/button'
import { Label } from '@/components/ui/label'
import { Textarea } from '@/components/ui/textarea'
import { Separator } from '@/components/ui/separator'
import ReportStatusBadge from '@/components/reports/ReportStatusBadge'
import RiskCategorySelect from '@/components/reports/RiskCategorySelect'
import SectionHeading from '@/components/reports/SectionHeading'
import { updateUir } from '@/app/dashboard/reports/securityassistant/uir/actions'
import type { RiskCategory } from '@/types/reports'
import { splitLocalDateTime, joinLocalDateTime } from '@/lib/datetime/split-local'
import { isoToPhtLocal, phtDateOf } from '@/lib/datetime/pht'
import FiledLateChip from '@/components/uir/FiledLateChip'
import { TAP_ALWAYS } from '@/lib/ui/tap-target'
import { useNarrativeForm, NarrativeConflictNotice } from '@/components/reports/narrative-form'
import { UIR_NARRATIVE_FIELDS, pickNarrativeValues, type NarrativeField } from '@/lib/reports/narrative-fields'
import { ReportTextProvider, useReportText } from '@/components/reports/ai-grammar/ReportTextProvider'
import { useNarrativeBridge } from '@/components/reports/ai-grammar/useNarrativeBridge'
import AiGrammarPanel from '@/components/reports/ai-grammar/AiGrammarPanel'

/** The narrative controls this card renders — no HOW (so it is never written). */
const STACKED_FIELDS: readonly NarrativeField[] = ['who_text', 'what_text', 'where_text', 'why_text', 'actions_taken']

const inputCls =
  `w-full border border-gray-300 rounded-md px-3 py-2 text-base md:text-sm focus:outline-none focus:ring-2 focus:ring-blue-500 ${TAP_ALWAYS}`

// 44px checkbox row — copied from the `CheckRow` idiom in
// `mcdonalds/inspection/new/SAInspectionSPForm.tsx`. The `<label>` is the
// tap target (`px-4 py-3` = 44px); the real checkbox stays in the form
// (same `name`, same `defaultChecked`) but is visually `sr-only`.
function CheckRow({
  name, label, defaultChecked, disabled,
}: {
  name: string
  label: string
  defaultChecked?: boolean
  disabled?: boolean
}) {
  const [checked, setChecked] = useState(!!defaultChecked)
  return (
    <label className={`flex items-center gap-3 px-4 py-3 rounded-xl transition-colors border ${
      disabled ? 'cursor-not-allowed opacity-60' : 'cursor-pointer'
    } ${checked ? 'bg-green-50 border-green-200 text-green-800' : 'bg-gray-50 border-gray-200 text-gray-700'}`}>
      <input type="checkbox" name={name} checked={checked} disabled={disabled}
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

type UirItem = {
  id: string
  uir_ref: string | null
  incident_date: string
  created_at?: string | null
  /** The guard's Submit tap (null on rows from before the column existed). */
  filed_at?: string | null
  review_status: string
  risk_category: string | null
  who_text: string | null
  what_text: string | null
  when_text: string | null
  where_text: string | null
  why_text: string | null
  /** Never rendered or sent by this editor; carried only so the shared text (the AI panel's) knows it. */
  how_text?: string | null
  actions_taken: string | null
  agency_notified: boolean
  guard_controllable: boolean | null
  reviewer_notes: string | null
  narrative_rev: number
  /** Read only through a coverage window (server-computed): the card renders read-only whatever the page's canEdit. */
  view_only?: boolean
}


/** One shared text per editable card — the panel, the fields and the form must all show the same rev/text — and the provider's
 *  presence does NOT depend on the AI hint: the hint is recomputed on every server render and can flip, and a flip that changed the
 *  tree shape here would remount the card (dropping its expanded state and every unsaved edit). Only the AI panel follows the hint.
 *  The provider adopts a newer `narrative_rev` from the props itself, so a revalidated page still reaches the card. */
function UirCard({ uir, canEdit, aiReviewHint, dutyDate }: { uir: UirItem; canEdit: boolean; aiReviewHint: boolean; dutyDate?: string }) {
  const ai = aiReviewHint && canEdit
  if (!canEdit) return <UirCardBody uir={uir} canEdit={false} ai={false} dutyDate={dutyDate} />
  return (
    <ReportTextProvider initialValues={pickNarrativeValues(uir, UIR_NARRATIVE_FIELDS)} initialRev={uir.narrative_rev}>
      <UirCardBody uir={uir} canEdit ai={ai} dutyDate={dutyDate} />
    </ReportTextProvider>
  )
}

function UirCardBody({ uir, canEdit, ai, dutyDate }: { uir: UirItem; canEdit: boolean; ai: boolean; dutyDate?: string }) {
  const [expanded, setExpanded] = useState(false)
  const [state, formAction, pending] = useActionState(
    updateUir.bind(null, uir.id),
    {},
  )
  const text = useReportText()   // null without the provider (read-only card)
  // Starting point = the card's shared text when there is one (an AI apply that landed before this mounted shows on first paint);
  // useNarrativeForm re-adopts whenever initial.rev moves afterwards (typed fields are kept, the notice is raised).
  const narrative = useNarrativeForm({
    fields: STACKED_FIELDS,
    initial: text
      ? { rev: text.rev, values: pickNarrativeValues(text.values, STACKED_FIELDS) }
      : { rev: uir.narrative_rev, values: pickNarrativeValues(uir, STACKED_FIELDS) },
    saveState: state,
    pending,
  })
  // A successful save pushes ITS text + rev out (an older reply cannot roll the shared text back), and the form is reconciled to the
  // provider's newer text after a delayed save reply (R13).
  useNarrativeBridge(text, state, narrative, STACKED_FIELDS)
  // The collapsed summary shows the COMMITTED text: with a provider that is its values (an AI correction or a save moves them; the
  // props are only the page's load-time copy), else the props.
  const summarySource = text ? text.values : uir
  const summary = summarySource.what_text ?? summarySource.who_text ?? '—'
  // Fields already disable when approved (SA can't re-edit); a read-only admin
  // can't edit at all, even while still pending — AND canEdit into the existing check.
  const approved = uir.review_status === 'approved' || !canEdit
  const { date: initDay, time: initTime } = splitLocalDateTime(isoToPhtLocal(uir.incident_date))
  const [incidentDay, setIncidentDay] = useState(initDay)
  const [incidentTime, setIncidentTime] = useState(initTime)

  return (
    <Card className={uir.review_status === 'pending' ? 'border-yellow-300' : ''}>
      <CardHeader className="pb-2">
        <div className="flex items-center justify-between">
          <div>
            <CardTitle className="text-sm font-semibold">
              {uir.uir_ref ?? 'UIR'} &middot;{' '}
              {new Date(uir.incident_date).toLocaleTimeString('en-PH', {
                timeStyle: 'short',
                timeZone: 'Asia/Manila',
              })}
              {/* Listed by DUTY day: a night-shift UIR written after midnight (before 8 AM) belongs to the night before. */}
              {dutyDate && phtDateOf(uir.incident_date) > dutyDate && (
                <span className="ml-1.5 text-xs font-normal text-indigo-600" title="Night shift: UIRs up to 8 AM count for the night before">after midnight</span>
              )}
            </CardTitle>
            <p className="text-xs text-gray-500 mt-0.5">
              {uir.risk_category ?? 'No risk category'}
            </p>
            {uir.view_only && <p className="text-xs text-gray-500 mt-0.5">Covered site: view only</p>}
          </div>
          <div className="flex items-center gap-2">
            <FiledLateChip incidentAt={uir.incident_date} filedAt={uir.filed_at} createdAt={uir.created_at} />
            <ReportStatusBadge value={uir.review_status} />
            <Button
              variant="ghost"
              size="sm"
              onClick={() => {
                // Collapsing unmounts the textareas and drops unsaved text — forget it too.
                if (expanded) narrative.discardEdits()
                setExpanded((e) => !e)
              }}
              className={TAP_ALWAYS}
            >
              {expanded ? 'Collapse' : uir.view_only ? 'View' : 'Edit'}
            </Button>
          </div>
        </div>
        {!expanded && (
          <p className="text-xs text-gray-600 mt-1 line-clamp-2">
            {summary}
          </p>
        )}
      </CardHeader>

      {expanded && (
        <CardContent className="pt-0">
          <Separator className="mb-4" />
          {ai && uir.review_status === 'pending' && (
            <div className="mb-4">
              <AiGrammarPanel kind="uir" reportId={uir.id} eligibilityKey={uir.review_status} compact />
            </div>
          )}
          {state?.error && (
            <div className="mb-3 bg-red-50 border border-red-200 rounded-md p-3 text-sm text-red-700">
              {state.error}
            </div>
          )}
          {state?.success && (
            <div className="mb-3 bg-green-50 border border-green-200 rounded-md p-3 text-sm text-green-700">
              Saved.
            </div>
          )}
          <form
            onSubmit={(e) => {
              e.preventDefault()
              const fd = new FormData(e.currentTarget)
              startTransition(() => formAction(fd))
            }}
            className="space-y-4"
          >
            {narrative.baseInputs}
            <NarrativeConflictNotice form={narrative} />
            <div>
              <Label htmlFor={`incident_date_day_${uir.id}`}>Date &amp; Time</Label>
              <input type="hidden" name="incident_date" value={joinLocalDateTime(incidentDay, incidentTime)} />
              <div className="grid grid-cols-2 gap-2 mt-1">
                <input
                  id={`incident_date_day_${uir.id}`}
                  type="date"
                  value={incidentDay}
                  onChange={(e) => setIncidentDay(e.target.value)}
                  disabled={approved}
                  className={inputCls}
                />
                <input
                  type="time"
                  value={incidentTime}
                  onChange={(e) => setIncidentTime(e.target.value)}
                  disabled={approved}
                  className={inputCls}
                />
              </div>
            </div>
            <RiskCategorySelect
              defaultValue={(uir.risk_category ?? undefined) as RiskCategory | undefined}
              disabled={!canEdit}
            />
            <SectionHeading title="5 W's" />
            {(['who', 'what', 'when', 'where', 'why'] as const).map((w) => (
              <div key={w}>
                <Label htmlFor={`${w}_${uir.id}`} className="capitalize">
                  {w}
                </Label>
                <Textarea
                  id={`${w}_${uir.id}`}
                  {...(w === 'when'
                    ? { name: 'when_text', defaultValue: uir.when_text ?? '' }
                    : narrative.field(`${w}_text` as NarrativeField))}
                  disabled={approved}
                  className="mt-1"
                />
              </div>
            ))}
            <div>
              <Label htmlFor={`actions_${uir.id}`}>Actions Taken</Label>
              <Textarea
                id={`actions_${uir.id}`}
                {...narrative.field('actions_taken')}
                disabled={approved}
                className="mt-1"
              />
            </div>
            <div className="flex flex-col gap-1">
              <CheckRow name="agency_notified" label="Agency notified"
                defaultChecked={uir.agency_notified} disabled={approved} />
              <CheckRow name="guard_controllable" label="Guard-controllable"
                defaultChecked={!!uir.guard_controllable} disabled={approved} />
            </div>
            <div>
              <Label htmlFor={`notes_${uir.id}`}>Reviewer Notes</Label>
              <Textarea
                id={`notes_${uir.id}`}
                name="reviewer_notes"
                defaultValue={uir.reviewer_notes ?? ''}
                disabled={approved}
                className="mt-1"
              />
            </div>
            {!approved && (
              <Button type="submit" size="sm" disabled={pending} className={TAP_ALWAYS}>
                {pending ? 'Saving…' : 'Save edits'}
              </Button>
            )}
          </form>
        </CardContent>
      )}
    </Card>
  )
}

export default function StackedUirEditor({
  uirs,
  canEdit = false,
  aiReviewHint = false,
  dutyDate,
}: {
  uirs: UirItem[]
  /** The duty day (YYYY-MM-DD, Manila) this page lists; a UIR whose incident date is later is labelled "after midnight". */
  dutyDate?: string
  /** Classification axis, computed server-side and threaded down — never re-derive in a child. Defaults false so an unthreaded caller fails closed. */
  canEdit?: boolean
  /** Server-computed review hint (`canEdit && reviewHint('uir_review')`): a network hint, never the gate. Defaults false so an unthreaded caller fails closed. */
  aiReviewHint?: boolean
}) {
  return (
    <div className="space-y-3">
      <p className="text-xs text-gray-500">
        {uirs.length} UIR{uirs.length !== 1 ? 's' : ''} for this duty day. Night shift: UIRs up to 8 AM count for the night before.
      </p>
      {uirs.map((uir) => (
        <UirCard key={uir.id} uir={uir} canEdit={canEdit && !uir.view_only} aiReviewHint={aiReviewHint} dutyDate={dutyDate} />
      ))}
    </div>
  )
}
