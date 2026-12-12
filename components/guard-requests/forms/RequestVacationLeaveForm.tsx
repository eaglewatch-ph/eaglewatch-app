// app/dashboard/supervisors-portal/roster/forms/RequestVacationLeaveForm.tsx
'use client'

import { useState, useTransition, useEffect } from 'react'
import { submitGuardRequest, resubmitFlaggedRequest } from '@/lib/guard-requests/actions'
import RequestFormShell from './RequestFormShell'
import EagerUploader from '@/components/reports/EagerUploader'
import SupervisorRecommendationPanel from './shared/SupervisorRecommendationPanel'
import DetachmentDetailsPanel from './shared/DetachmentDetailsPanel'
import GuardDetailsPanel from './shared/GuardDetailsPanel'
import RecruitBenefitBlock from './shared/RecruitBenefitBlock'
import type { SupervisorRecommendation, GuardRequestRow } from '@/lib/guard-requests/types'
import { addDaysPHT } from '@/lib/datetime/pht'
import { useToday } from '@/lib/datetime/today-context'
import RestoredDraftBanner from '@/components/forms/RestoredDraftBanner'
import { useControlledDraft } from '@/lib/forms/use-controlled-draft'
import { draftKey } from '@/lib/forms/draft-storage'
import { TAP_MD } from '@/lib/ui/tap-target'

type Props = {
  guardId: string
  guardName: string
  guardCode: string
  detachmentId: string
  detachmentLabel: string
  onClose: () => void
  onSuccess: () => void
  userId: string
  /**
   * 'create' (default): submits a new request via submitGuardRequest.
   * 'revise': re-files a flagged request via resubmitFlaggedRequest.
   *           Prefills editable fields from `initialRequest`; uploads
   *           are skipped (re-uploading letter/ticket isn't part of the
   *           narrow revise shape — supervisor can Cancel + re-file
   *           if the documents themselves need replacing).
   */
  mode?: 'create' | 'revise'
  /** Required when mode='revise'. Supplies the request id + prefill values.
   * Includes `status` so the form can adapt banner + submit-button copy
   * between "flagged" (resubmit) and "pending" (in-place edit). */
  initialRequest?: Pick<GuardRequestRow,
    'id' | 'status' | 'start_date' | 'end_date' | 'date_submitted' | 'reason' |
    'location_during_leave' | 'unused_recruit_benefit' |
    'supervisor_recommendation' | 'supervisor_reason' | 'supervisor_remarks'
  >
  /**
   * Set when the form is being opened from the roster's "Extend Vacation
   * Leave" menu item. The form is otherwise a standard `create` (no FK
   * link is written between the new row and the parent), but the UI
   * pre-fills the start date to `previousEndDate + 1`, locks the start
   * field (extensions are by definition contiguous), seeds the location
   * placeholder, and renders a context banner so the supervisor knows
   * they're continuing an existing leave.
   */
  extensionContext?: {
    sourceVlRequestId: string
    previousEndDate: string
    previousLocation: string | null
  }
}

export default function RequestVacationLeaveForm(p: Props) {
  const isRevise = p.mode === 'revise' && !!p.initialRequest
  const init = p.initialRequest
  const isExtension = !isRevise && !!p.extensionContext
  const extCtx = p.extensionContext
  // Server-computed (app/dashboard/layout.tsx), not a fresh clock read here —
  // a guard's phone clock can be skewed and this seeds a real submitted-date
  // record. See lib/datetime/today-context.tsx.
  const today = useToday()

  const [pending, startTransition] = useTransition()
  const [error, setError] = useState<string | null>(null)

  // In extension mode, pre-fill start = previousEndDate + 1 (PHT-stable
  // arithmetic via the same noon-UTC trick used elsewhere in the codebase).
  const extensionStartDate = extCtx ? addDaysPHT(extCtx.previousEndDate, 1) : ''

  const [startDate, setStart]    = useState(init?.start_date ?? extensionStartDate)
  const [endDate, setEnd]        = useState(init?.end_date ?? '')
  const [dateSubmitted, setDS]   = useState(init?.date_submitted ?? today)
  const [reason, setReason]      = useState(init?.reason ?? '')
  const [location, setLocation]  = useState(init?.location_during_leave ?? '')
  const [letterState, setLetterState] = useState<{ url: string | null; pending: boolean; hasError: boolean }>({ url: null, pending: false, hasError: false })
  const [ticketState, setTicketState] = useState<{ url: string | null; pending: boolean; hasError: boolean }>({ url: null, pending: false, hasError: false })
  const [recruitBenefit, setRB]  = useState(init?.unused_recruit_benefit ?? '')
  const [rec, setRec]            = useState<SupervisorRecommendation | ''>(init?.supervisor_recommendation ?? '')
  const [recReason, setRecReas]  = useState(init?.supervisor_reason ?? '')
  const [remarks, setRemarks]    = useState(init?.supervisor_remarks ?? '')

  // ── Draft autosave (PWA PR4c) ────────────────────────────────────────────
  const [draftDismissed, setDraftDismissed] = useState(false)
  const { restored, restoredAt, clear: clearDraft } = useControlledDraft(
    { reason, rec_reason: recReason, remarks },
    {
      storageKey: draftKey('gr-vacation-leave', p.userId, p.guardId),
      enabled: !!p.userId && p.mode !== 'revise',
    },
  )
  useEffect(() => {
    if (!restored) return
    if (typeof restored.reason === 'string') setReason(restored.reason)
    if (typeof restored.rec_reason === 'string') setRecReas(restored.rec_reason)
    if (typeof restored.remarks === 'string') setRemarks(restored.remarks)
  }, [restored])
  function discardDraft() {
    clearDraft()
    setReason('')
    setRecReas('')
    setRemarks('')
    setDraftDismissed(true)
  }
  // ── End draft autosave ───────────────────────────────────────────────────

  function submit() {
    setError(null)
    if (!startDate || !endDate)        { setError('Start and end dates are required'); return }
    if (endDate < startDate)           { setError('End date must be on or after start'); return }
    if (!reason)                       { setError('Reason is required'); return }

    // In revise mode the narrow action shape only sends start/end/reason —
    // the uploaded letter/ticket and recommendation aren't part of the
    // payload. Skip the file + recommendation validations so revisers
    // aren't forced to re-upload identical artefacts.
    if (!isRevise) {
      if (letterState.pending || ticketState.pending) { setError('A file is still uploading — wait, then submit.'); return }
      if (letterState.hasError || ticketState.hasError) { setError('A file failed to upload — retry or remove it.'); return }
      if (!letterState.url)              { setError('Request letter is required'); return }
      // Proof of return ticket is optional — not all leaves involve travel.
      if (!recruitBenefit)               { setError('Unused Recruit Benefit is required'); return }
      if (!rec)                          { setError('Recommendation is required'); return }
      if ((rec === 'no' || rec === 'for_revision') && !recReason) { setError('Reason required for No / For Revision'); return }
    }

    startTransition(async () => {
      if (isRevise && init) {
        const res = await resubmitFlaggedRequest({
          request_id: init.id,
          start_date: startDate,
          end_date:   endDate,
          reason,
        })
        if (!res.ok) { setError(res.error); return }
        clearDraft()
        p.onSuccess()
        return
      }

      const res = await submitGuardRequest({
        request_type:              'vacation_leave',
        subject_guard_id:          p.guardId,
        detachment_id:             p.detachmentId,
        start_date:                startDate,
        end_date:                  endDate,
        date_submitted:            dateSubmitted,
        reason,
        location_during_leave:     location || null,
        request_letter_url:        letterState.url!,
        proof_ticket_url:          ticketState.url,   // optional → null if not added
        unused_recruit_benefit:    recruitBenefit,
        supervisor_recommendation: rec as SupervisorRecommendation,
        supervisor_reason:         recReason || null,
        supervisor_remarks:        remarks || null,
      })
      if (!res.ok) { setError(res.error); return }
      clearDraft()
      p.onSuccess()
    })
  }

  // In revise mode the letter/ticket inputs are hidden — collapse the
  // step progression to dates → submit (treat as "step 4" once dates
  // are filled so the form doesn't look stuck on step 1).
  const currentStep = isRevise
    ? (startDate && endDate && reason ? 4 : 1)
    : rec ? 4 : recruitBenefit ? 3 : letterState.url && startDate && endDate ? 2 : 1

  const isPendingEdit = isRevise && init?.status === 'pending'
  const title = isRevise
    ? (isPendingEdit ? 'Edit Pending Vacation Leave' : 'Revise Flagged Vacation Leave')
    : isExtension
      ? 'Extend Vacation Leave'
      : 'Request Vacation Leave'
  const submitLabel = !isRevise
    ? undefined
    : isPendingEdit
      ? 'Save Changes'
      : 'Resubmit to Admin'

  return (
    <RequestFormShell
      requestType="vacation_leave"
      guardId={p.guardId}
      title={title}
      submitLabel={submitLabel}
      step={currentStep}
      guardName={p.guardName}
      guardCode={p.guardCode}
      detachmentLabel={p.detachmentLabel}
      onClose={p.onClose}
      onSubmit={submit}
      pending={pending || letterState.pending || letterState.hasError || ticketState.pending || ticketState.hasError}
      error={error}
    >
      {{
        request: (
          <div className="space-y-2 text-sm">
            {restoredAt !== null && !draftDismissed && (
              <RestoredDraftBanner savedAt={restoredAt} onDiscard={discardDraft} />
            )}
            {isRevise && (
              isPendingEdit ? (
                <div className="rounded-md bg-blue-50 border border-blue-200 px-3 py-2 text-xs text-blue-800">
                  Editing your pending request. Only <b>dates</b> and <b>reason</b> are
                  editable here. Changes save in place — admin has not yet
                  reviewed, so no resubmit is needed.
                </div>
              ) : (
                <div className="rounded-md bg-amber-50 border border-amber-200 px-3 py-2 text-xs text-amber-800">
                  Revising a flagged request. Only <b>dates</b> and <b>reason</b> are
                  editable here. To change recommendation, remarks, or re-upload
                  the letter / ticket, cancel and file a new request.
                </div>
              )
            )}
            {isExtension && extCtx && (
              <div className="rounded-md bg-cyan-50 border border-cyan-200 px-3 py-2 text-xs text-cyan-900">
                Extending <b>{p.guardName}</b>&apos;s current Vacation Leave ending{' '}
                <b>{formatDateLabel(extCtx.previousEndDate)}</b>. The new request
                starts the next day — fill in the new <b>End date</b> and a
                short <b>Reason</b> for the extension.
              </div>
            )}
            <FieldRow label="Date submitted (guard → supervisor)" required>
              <input type="date" value={dateSubmitted} onChange={(e) => setDS(e.target.value)} className={input} disabled={isRevise} />
            </FieldRow>
            <FieldRow label="Start date" required>
              <input
                type="date"
                value={startDate}
                onChange={(e) => setStart(e.target.value)}
                className={input}
                readOnly={isExtension}
                disabled={isExtension}
              />
              {isExtension && (
                <p className="mt-1 text-[11px] text-slate-500 italic">
                  Locked — extensions must be contiguous with the previous VL.
                </p>
              )}
            </FieldRow>
            <FieldRow label="End date" required>
              <input type="date" value={endDate} onChange={(e) => setEnd(e.target.value)} className={input} />
            </FieldRow>
            <FieldRow label="Reason" required>
              <textarea rows={2} value={reason} onChange={(e) => setReason(e.target.value)} className={input + ' resize-none'} />
            </FieldRow>
            <FieldRow label="Location during leave">
              <input
                type="text"
                value={location}
                onChange={(e) => setLocation(e.target.value)}
                placeholder={isExtension && extCtx?.previousLocation
                  ? `${extCtx.previousLocation} (continued)`
                  : 'e.g. Iloilo City'}
                className={input}
                disabled={isRevise}
              />
            </FieldRow>
            {!isRevise && (
              <>
                <FieldRow label="Request letter (PDF or image)" required>
                  <EagerUploader
                    name="request_letter_url"
                    folder="guard-requests/letter"
                    userId={p.userId}
                    accept=".pdf,.jpg,.jpeg,.png"
                    capture={undefined}
                    onStateChange={(s) => setLetterState({ url: s.urls[0] ?? null, pending: s.pending, hasError: s.hasError })}
                  />
                </FieldRow>
                <FieldRow label="Proof of return ticket (optional)">
                  <EagerUploader
                    name="proof_ticket_url"
                    folder="guard-requests/ticket"
                    userId={p.userId}
                    accept=".pdf,.jpg,.jpeg,.png"
                    capture={undefined}
                    onStateChange={(s) => setTicketState({ url: s.urls[0] ?? null, pending: s.pending, hasError: s.hasError })}
                  />
                </FieldRow>
              </>
            )}
          </div>
        ),
        detachment: startDate && endDate ? (
          <DetachmentDetailsPanel detachmentId={p.detachmentId} startDate={startDate} endDate={endDate} subjectGuardId={p.guardId} />
        ) : (
          <div className="text-xs text-slate-400 italic">Fill in dates to see detachment context.</div>
        ),
        guard: (
          // The required input sits beside the panel, not in it: the panel hides its body on a null/failed read.
          <div className="space-y-3">
            <GuardDetailsPanel guardId={p.guardId} requestType="vacation_leave" />
            <RecruitBenefitBlock>
              <input type="text" value={recruitBenefit} onChange={(e) => setRB(e.target.value)}
                     placeholder='e.g. "2 vacation days" or "₱500 gear allowance"'
                     className={`w-full rounded-md border border-purple-300 bg-white px-2 py-1 text-base md:text-sm ${TAP_MD}`} />
            </RecruitBenefitBlock>
          </div>
        ),
        recommend: (
          <SupervisorRecommendationPanel
            recommendation={rec} reason={recReason} remarks={remarks}
            onRecommendationChange={setRec} onReasonChange={setRecReas} onRemarksChange={setRemarks}
          />
        ),
      }}
    </RequestFormShell>
  )
}

const input = `w-full rounded-md border border-slate-300 bg-white px-2 py-1 text-base md:text-sm ${TAP_MD}`

function FieldRow({ label, required, children }: { label: string; required?: boolean; children: React.ReactNode }) {
  return (
    <div>
      <label className="block text-[11px] uppercase tracking-wide font-bold text-slate-600 mb-1">
        {label} {required && <span className="text-rose-500">*</span>}
      </label>
      {children}
    </div>
  )
}


function formatDateLabel(dateStr: string): string {
  if (!dateStr) return ''
  const dt = new Date(dateStr + 'T12:00:00Z')
  return dt.toLocaleDateString('en-PH', {
    month: 'short', day: 'numeric', year: 'numeric',
  })
}
