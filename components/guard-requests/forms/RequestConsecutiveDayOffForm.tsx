// app/dashboard/supervisors-portal/roster/forms/RequestConsecutiveDayOffForm.tsx
'use client'

import { useState, useTransition, useEffect } from 'react'
import { submitGuardRequest, resubmitFlaggedRequest } from '@/lib/guard-requests/actions'
import RequestFormShell from './RequestFormShell'
import EagerUploader from '@/components/reports/EagerUploader'
import SupervisorRecommendationPanel from './shared/SupervisorRecommendationPanel'
import DetachmentDetailsPanel from './shared/DetachmentDetailsPanel'
import GuardDetailsPanel from './shared/GuardDetailsPanel'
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
  allowsConsecDo: boolean
  onClose: () => void
  onSuccess: () => void
  userId: string
  /**
   * 'create' (default): submits via submitGuardRequest.
   * 'revise': re-files a flagged request via resubmitFlaggedRequest.
   *           Prefills start_date + reason; uploads/recommendation hidden.
   */
  mode?: 'create' | 'revise'
  initialRequest?: Pick<GuardRequestRow,
    'id' | 'status' | 'start_date' | 'end_date' | 'date_submitted' | 'reason' |
    'location_during_leave' | 'unused_recruit_benefit' |
    'supervisor_recommendation' | 'supervisor_reason' | 'supervisor_remarks'
  >
}

export default function RequestConsecutiveDayOffForm(p: Props) {
  const isRevise = p.mode === 'revise' && !!p.initialRequest
  const init = p.initialRequest
  // Server-computed (app/dashboard/layout.tsx), not a fresh clock read here —
  // a guard's phone clock can be skewed and this seeds a real submitted-date
  // record. See lib/datetime/today-context.tsx.
  const today = useToday()

  const [pending, startTransition] = useTransition()
  const [error, setError] = useState<string | null>(null)

  const [dateSubmitted, setDS]   = useState(init?.date_submitted ?? today)
  const [startDate, setStart]    = useState(init?.start_date ?? '')
  const [reason, setReason]      = useState(init?.reason ?? '')
  const [letterState, setLetterState] = useState<{ url: string | null; pending: boolean; hasError: boolean }>({ url: null, pending: false, hasError: false })
  const [rec, setRec]            = useState<SupervisorRecommendation | ''>(init?.supervisor_recommendation ?? '')
  const [recReason, setRecReas]  = useState(init?.supervisor_reason ?? '')
  const [remarks, setRemarks]    = useState(init?.supervisor_remarks ?? '')

  const endDate = addDaysPHT(startDate, 1)

  // ── Draft autosave (PWA PR4c) ────────────────────────────────────────────
  const [draftDismissed, setDraftDismissed] = useState(false)
  const { restored, restoredAt, clear: clearDraft } = useControlledDraft(
    { reason, rec_reason: recReason, remarks },
    {
      storageKey: draftKey('gr-consec-do', p.userId, p.guardId),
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
    if (!p.allowsConsecDo)             { setError('This detachment does not allow consecutive day-off requests'); return }
    if (!startDate)                    { setError('Start date is required'); return }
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
          start_date: startDate,
          end_date:   addDaysPHT(startDate, 1), // server recomputes for consec anyway
          reason,
        })
        if (!res.ok) { setError(res.error); return }
        clearDraft()
        p.onSuccess()
        return
      }

      const res = await submitGuardRequest({
        request_type:              'consecutive_day_off',
        subject_guard_id:          p.guardId,
        detachment_id:             p.detachmentId,
        start_date:                startDate,
        end_date:                  addDaysPHT(startDate, 1),  // Day 2; server also computes this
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

  // Hard guard: if detachment doesn't allow consec-DO, render an inert
  // shell. (Revise-mode rows on a previously-allowed-now-disallowed
  // detachment are a rare edge case — block them here too: data integrity
  // beats letting a supervisor resubmit something the detachment can no
  // longer support.)
  if (!p.allowsConsecDo) {
    return (
      <RequestFormShell
        requestType="consecutive_day_off"
        guardId={p.guardId}
        title={isRevise ? 'Revise Flagged Consecutive Day-off' : 'Request Consecutive Day-off'}
        step={1}
        guardName={p.guardName}
        guardCode={p.guardCode}
        detachmentLabel={p.detachmentLabel}
        onClose={p.onClose}
        onSubmit={() => { /* noop — disabled */ }}
        pending={true}
        error={null}
      >
        {{
          request: (
            <div className="rounded-md bg-slate-50 border border-slate-200 px-3 py-4 text-sm text-slate-600 text-center">
              This detachment does not allow consecutive day-off requests.
            </div>
          ),
          detachment: <div className="text-xs text-slate-400 italic">N/A</div>,
          guard:      <div className="text-xs text-slate-400 italic">N/A</div>,
          recommend:  <div className="text-xs text-slate-400 italic">N/A</div>,
        }}
      </RequestFormShell>
    )
  }

  const currentStep = isRevise
    ? (startDate && reason ? 4 : 1)
    : rec ? 4 : letterState.url && startDate ? 2 : 1

  const isPendingEdit = isRevise && init?.status === 'pending'
  const title = !isRevise
    ? 'Request Consecutive Day-off'
    : isPendingEdit
      ? 'Edit Pending Consecutive Day-off'
      : 'Revise Flagged Consecutive Day-off'
  const submitLabel = !isRevise
    ? undefined
    : isPendingEdit
      ? 'Save Changes'
      : 'Resubmit to Admin'

  return (
    <RequestFormShell
      requestType="consecutive_day_off"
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
                  Editing your pending request. Only <b>start date</b> and <b>reason</b> are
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
            {!isRevise && (
              <div className="bg-emerald-50 border-l-2 border-emerald-400 px-3 py-2 text-xs text-emerald-800">
                Eligible — this detachment allows consecutive day-off (province area).
              </div>
            )}
            <FieldRow label="Date submitted (guard → supervisor)" required>
              <input type="date" value={dateSubmitted} onChange={(e) => setDS(e.target.value)} className={input} disabled={isRevise} />
            </FieldRow>
            <FieldRow label="Start date (Day 1)" required>
              <input type="date" value={startDate} onChange={(e) => setStart(e.target.value)} className={input} />
            </FieldRow>
            {startDate && (
              <div className="text-xs text-slate-500 pl-1">
                End date (Day 2): <span className="font-semibold text-slate-700">{endDate}</span>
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
        detachment: startDate ? (
          <DetachmentDetailsPanel detachmentId={p.detachmentId} startDate={startDate} endDate={endDate} subjectGuardId={p.guardId} />
        ) : (
          <div className="text-xs text-slate-400 italic">Fill in start date to see detachment context.</div>
        ),
        guard: (
          <GuardDetailsPanel guardId={p.guardId} requestType="consecutive_day_off" />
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

