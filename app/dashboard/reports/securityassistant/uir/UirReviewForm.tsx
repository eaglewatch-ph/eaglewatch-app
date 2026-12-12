'use client'

import { startTransition, useActionState, useState } from 'react'
import { updateUir } from './actions'
import IncidentClassificationSelect from '@/components/reports/IncidentClassificationSelect'
import { Textarea } from '@/components/ui/textarea'
import SectionHeading from '@/components/reports/SectionHeading'
import type { RiskCategory } from '@/types/reports'
import { isoToPhtLocal } from '@/lib/datetime/pht'
import { TAP_ALWAYS } from '@/lib/ui/tap-target'
import { useNarrativeForm, NarrativeConflictNotice } from '@/components/reports/narrative-form'
import { UIR_NARRATIVE_FIELDS, pickNarrativeValues } from '@/lib/reports/narrative-fields'
import { useReportText } from '@/components/reports/ai-grammar/ReportTextProvider'
import { useNarrativeBridge } from '@/components/reports/ai-grammar/useNarrativeBridge'
import { NarrativeHistoryLink } from '@/components/reports/ai-grammar/NarrativeHistory'

const inputCls = `w-full border border-gray-300 rounded-md px-3 py-2 text-base md:text-sm focus:outline-none focus:ring-2 focus:ring-blue-500 ${TAP_ALWAYS}`

export type UirDetail = {
  id: string
  review_status: 'pending' | 'for_revision' | 'rejected' | 'approved'
  incident_date: string
  incident_type: string | null
  risk_category: string | null
  who_text: string | null
  what_text: string | null
  when_text: string | null
  where_text: string | null
  why_text: string | null
  how_text: string | null
  actions_taken: string | null
  agency_notified: boolean
  guard_controllable: boolean | null
  email_recipients: string | null
  reviewer_notes: string | null
  narrative_rev: number
}

interface Props {
  uir: UirDetail
  canApprove: boolean
  /** Classification axis, computed server-side and threaded down — never re-derive in a child. Defaults false so an unthreaded caller fails closed. */
  canEdit?: boolean
}


// Existing free-form when_text values may be arbitrary strings ("April 30")
// from before the picker conversion. Only pre-fill when the stored value is
// already in datetime-local shape; otherwise leave blank so the user picks.
function isLocalDateTimeStr(v: string | null): boolean {
  return !!v && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(v)
}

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

export default function UirReviewForm({ uir, canApprove, canEdit = false }: Props) {
  const approved = uir.review_status === 'approved'
  const rejected = uir.review_status === 'rejected'
  const [saveState, saveAction, savePending] = useActionState(updateUir.bind(null, uir.id), {})

  const text = useReportText()   // null outside the detail page's provider
  // The form is created ONCE, so its starting point must already be the page's shared text: when the provider is newer than
  // the props (an AI apply landed before this mounted) the first paint shows it, not the older props text (mirrors CriticalIncidentDetail).
  const narrative = useNarrativeForm({
    fields: UIR_NARRATIVE_FIELDS,
    initial: text
      ? { rev: text.rev, values: pickNarrativeValues(text.values, UIR_NARRATIVE_FIELDS) }
      : { rev: uir.narrative_rev, values: pickNarrativeValues(uir, UIR_NARRATIVE_FIELDS) },
    saveState,
    pending: savePending,
  })
  // A rev that moves AFTER mount (an AI apply/reject, a revalidated page) is re-adopted by useNarrativeForm itself: `initial` follows the
  // provider, and the hook adopts whenever initial.rev changes (keeping typed fields and raising the "updated while you were editing" notice).

  // A successful save pushes ITS text out (the panel re-keys on the new rev, the copy buttons follow), and the form is reconciled to the
  // provider's newer text after a delayed save reply (R13: Keep mine + an older reply must not leave it behind).
  useNarrativeBridge(text, saveState, narrative, UIR_NARRATIVE_FIELDS)

  const err = saveState.error
  const ok = saveState.success

  // SA cannot re-edit approved/rejected; admin can. A read-only admin
  // (canEdit false) can't edit at all, even while still pending.
  const disabled = ((approved || rejected) && !canApprove) || !canEdit

  return (
    <div className="space-y-6">
      {err && <div className="rounded-md bg-red-50 border border-red-200 p-3 text-sm text-red-700">{err}</div>}
      {ok && <div className="rounded-md bg-green-50 border border-green-200 p-3 text-sm text-green-700">Saved.</div>}

      <form
        onSubmit={(e) => {
          e.preventDefault()
          const fd = new FormData(e.currentTarget)
          startTransition(() => saveAction(fd))
        }}
        className="space-y-8"
      >
        {narrative.baseInputs}
        <NarrativeConflictNotice form={narrative} />
        <SectionHeading title="Incident Overview" />
        <div>
          <label className="block text-sm font-medium text-gray-700 mb-1">Date &amp; Time of Incident</label>
          <input type="datetime-local" name="incident_date"
            defaultValue={isoToPhtLocal(uir.incident_date)}
            disabled={disabled} className={inputCls} />
        </div>

        <IncidentClassificationSelect
          defaultCategory={(uir.risk_category ?? undefined) as RiskCategory | undefined}
          defaultType={uir.incident_type ?? undefined}
          disabled={disabled}
        />

        <SectionHeading title="5W + H of the Incident" />
        {(['who', 'what', 'where', 'why', 'how'] as const).map((w) => (
          <div key={w}>
            <label className="block text-sm font-medium text-gray-700 mb-1 capitalize">{w}</label>
            <Textarea {...narrative.field(`${w}_text` as const)}
              disabled={disabled} className={inputCls} />
            <NarrativeHistoryLink field={`${w}_text` as const} />
          </div>
        ))}
        {/* "When" is a datetime picker (not a free-form textarea) so the
            response time is captured precisely. Stored as text in the DB
            in YYYY-MM-DDTHH:mm format. */}
        <div>
          <label className="block text-sm font-medium text-gray-700 mb-1">When</label>
          <input
            type="datetime-local"
            name="when_text"
            defaultValue={isLocalDateTimeStr(uir.when_text) ? uir.when_text! : ''}
            disabled={disabled}
            className={inputCls}
          />
        </div>

        <SectionHeading title="Response & Notification" />
        <div>
          <label className="block text-sm font-medium text-gray-700 mb-1">Actions Taken</label>
          <Textarea {...narrative.field('actions_taken')}
            disabled={disabled} className={inputCls} />
          <NarrativeHistoryLink field="actions_taken" />
        </div>
        <div className="flex flex-col gap-2">
          <CheckRow name="agency_notified" label="Agency was notified"
            defaultChecked={uir.agency_notified} disabled={disabled} />
          <CheckRow name="guard_controllable" label="Incident is guard-controllable"
            defaultChecked={!!uir.guard_controllable} disabled={disabled} />
        </div>
        <div>
          <label className="block text-sm font-medium text-gray-700 mb-1">Email Recipients</label>
          <input type="text" name="email_recipients" defaultValue={uir.email_recipients ?? ''}
            placeholder="manager@example.com, ops@example.com"
            disabled={disabled} className={inputCls} />
        </div>

        <SectionHeading title="Reviewer Notes" />
        <Textarea name="reviewer_notes" defaultValue={uir.reviewer_notes ?? ''}
          placeholder="Notes for the record (visible to admins & supervisors)"
          disabled={disabled} className={inputCls} />

        {canEdit && (
          <div className="flex gap-3 pt-4 border-t border-gray-100">
            <button type="submit" disabled={savePending || disabled}
              className={`inline-flex items-center bg-blue-600 text-white rounded-md px-4 py-2 text-sm font-medium hover:bg-blue-700 disabled:opacity-50 ${TAP_ALWAYS}`}>
              {savePending ? 'Saving…' : 'Save edits'}
            </button>
          </div>
        )}
      </form>
    </div>
  )
}
