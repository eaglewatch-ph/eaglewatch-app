// app/dashboard/supervisors-portal/roster/forms/RequestSwapDayOffForm.tsx
'use client'

import { useState, useTransition, useEffect } from 'react'
import { submitGuardRequest, resubmitFlaggedRequest } from '@/lib/guard-requests/actions'
import RequestFormShell from './RequestFormShell'
import EagerUploader from '@/components/reports/EagerUploader'
import SupervisorRecommendationPanel from './shared/SupervisorRecommendationPanel'
import DetachmentDetailsPanel from './shared/DetachmentDetailsPanel'
import GuardDetailsPanel from './shared/GuardDetailsPanel'
import type { SupervisorRecommendation, GuardRequestRow } from '@/lib/guard-requests/types'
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
   *           Prefills date + reason; uploads/recommendation/remarks are
   *           hidden (the narrow revise action only carries dates + reason).
   */
  mode?: 'create' | 'revise'
  initialRequest?: Pick<GuardRequestRow,
    'id' | 'status' | 'start_date' | 'end_date' | 'date_submitted' | 'reason' |
    'location_during_leave' | 'unused_recruit_benefit' |
    'supervisor_recommendation' | 'supervisor_reason' | 'supervisor_remarks'
  >
}

export default function RequestSwapDayOffForm(p: Props) {
  const isRevise = p.mode === 'revise' && !!p.initialRequest
  const init = p.initialRequest
  // Server-computed (app/dashboard/layout.tsx), not a fresh clock read here —
  // a guard's phone clock can be skewed and this seeds a real submitted-date
  // record. See lib/datetime/today-context.tsx.
  const today = useToday()

  const [pending, startTransition] = useTransition()
  const [error, setError] = useState<string | null>(null)

  const [dateSubmitted, setDS]   = useState(init?.date_submitted ?? today)
  const [dateToBeOff, setDate]   = useState(init?.start_date ?? '')
  const [reason, setReason]      = useState(init?.reason ?? '')
  const [letterState, setLetterState] = useState<{ url: string | null; pending: boolean; hasError: boolean }>({ url: null, pending: false, hasError: false })
  const [rec, setRec]            = useState<SupervisorRecommendation | ''>(init?.supervisor_recommendation ?? '')
  const [recReason, setRecReas]  = useState(init?.supervisor_reason ?? '')
  const [remarks, setRemarks]    = useState(init?.supervisor_remarks ?? '')

  // ── Draft autosave (PWA PR4c) ────────────────────────────────────────────
  const [draftDismissed, setDraftDismissed] = useState(false)
  const { restored, restoredAt, clear: clearDraft } = useControlledDraft(
    { reason, rec_reason: recReason, remarks },
    {
      storageKey: draftKey('gr-swap-do', p.userId, p.guardId),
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
    if (!dateToBeOff)                  { setError('Date to be off is required'); return }
    if (!reason)                       { setError('Reason is required'); return }

    if (!isRevise) {
      if (letterState.pending) { setError('Your letter is still uploading — wait, then submit.'); return }
      if (letterState.hasError) { setError('The letter failed to upload — retry or remove it.'); return }
      if (!letterState.url) { setError('Request letter is required'); return }
      if (!rec)                          { setError('Recommendation is required'); return }
      if ((rec === 'no' || rec === 'for_revision') && !recReason) { setError('Reason required for No / For Revision'); return }
    }

    startTransition(async () => {
      if (isRevise && init) {
        const res = await resubmitFlaggedRequest({
          request_id: init.id,
          start_date: dateToBeOff,
          end_date:   dateToBeOff,    // server recomputes for swap_day_off anyway
          reason,
        })
        if (!res.ok) { setError(res.error); return }
        clearDraft()
        p.onSuccess()
        return
      }

      const res = await submitGuardRequest({
        request_type:              'swap_day_off',
        subject_guard_id:          p.guardId,
        detachment_id:             p.detachmentId,
        start_date:                dateToBeOff,
        end_date:                  dateToBeOff,    // single-day; server also computes this
        date_submitted:            dateSubmitted,
        reason,
        location_during_leave:     null,
        request_letter_url:        letterState.url!,
        proof_ticket_url:          null,
        supervisor_recommendation: rec as SupervisorRecommendation,
        supervisor_reason:         recReason || null,
        supervisor_remarks:        remarks || null,
      })
      if (!res.ok) { setError(res.error); return }
      clearDraft()
      p.onSuccess()
    })
  }

  // In revise mode the file/recommendation panels are hidden — collapse
  // the step indicator to dates → submit (else it'd be stuck on 1).
  const currentStep = isRevise
    ? (dateToBeOff && reason ? 4 : 1)
    : rec ? 4 : letterState.url && dateToBeOff ? 2 : 1

  const isPendingEdit = isRevise && init?.status === 'pending'
  const title = !isRevise
    ? 'Request Swap Day-off'
    : isPendingEdit
      ? 'Edit Pending Swap Day-off'
      : 'Revise Flagged Swap Day-off'
  const submitLabel = !isRevise
    ? undefined
    : isPendingEdit
      ? 'Save Changes'
      : 'Resubmit to Admin'

  return (
    <RequestFormShell
      requestType="swap_day_off"
      guardId={p.guardId}
      title={title}
      submitLabel={submitLabel}
      step={currentStep}
      guardName={p.guardName}
      guardCode={p.guardCode}
      detachmentLabel={p.detachmentLabel}
      onClose={p.onClose}
      onSubmit={submit}
      pending={pending || letterState.pending || letterState.hasError}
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
                  Editing your pending request. Only <b>date</b> and <b>reason</b> are
                  editable here. Changes save in place — admin has not yet
                  reviewed.
                </div>
              ) : (
                <div className="rounded-md bg-amber-50 border border-amber-200 px-3 py-2 text-xs text-amber-800">
                  Revise this flagged request. To edit other fields (recommendation,
                  attachments), cancel + re-file.
                </div>
              )
            )}
            <FieldRow label="Date submitted (guard → supervisor)" required>
              <input type="date" value={dateSubmitted} onChange={(e) => setDS(e.target.value)} className={input} disabled={isRevise} />
            </FieldRow>
            <FieldRow label="Date to be off" required>
              <input type="date" value={dateToBeOff} onChange={(e) => setDate(e.target.value)} className={input} />
            </FieldRow>
            {!isRevise && (
              <div className="bg-amber-50 border-l-2 border-amber-400 px-3 py-2 text-xs text-amber-800">
                Co-guards at this detachment will be notified to vote when you submit.
              </div>
            )}
            <FieldRow label="Reason" required>
              <textarea rows={2} value={reason} onChange={(e) => setReason(e.target.value)} className={input + ' resize-none'} />
            </FieldRow>
            {!isRevise && (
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
            )}
          </div>
        ),
        detachment: dateToBeOff ? (
          <DetachmentDetailsPanel detachmentId={p.detachmentId} startDate={dateToBeOff} endDate={dateToBeOff} subjectGuardId={p.guardId} />
        ) : (
          <div className="text-xs text-slate-400 italic">Fill in the date to see detachment context.</div>
        ),
        guard: (
          <GuardDetailsPanel guardId={p.guardId} requestType="swap_day_off" />
        ),
        recommend: isRevise ? (
          <div className="text-xs text-slate-500 italic">
            Supervisor recommendation is locked in revise mode.
            Original: {rec || '—'}{recReason && <> · &quot;{recReason}&quot;</>}
          </div>
        ) : (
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
