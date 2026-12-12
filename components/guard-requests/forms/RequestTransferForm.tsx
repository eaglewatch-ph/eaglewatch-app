// app/dashboard/supervisors-portal/roster/forms/RequestTransferForm.tsx
'use client'

import { useState, useTransition, useEffect } from 'react'
import { Star } from 'lucide-react'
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
import { TAP_MD, TAP_ICON_MD, TAP_SM } from '@/lib/ui/tap-target'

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
   * 'create' (default): submits via submitGuardRequest.
   * 'revise': re-files a flagged request via resubmitFlaggedRequest.
   *           Prefills effective date + reason; uploads, address/rating,
   *           and recommendation are hidden (the narrow revise shape only
   *           carries dates + reason).
   */
  mode?: 'create' | 'revise'
  initialRequest?: Pick<GuardRequestRow,
    'id' | 'status' | 'start_date' | 'end_date' | 'date_submitted' | 'reason' |
    'location_during_leave' | 'unused_recruit_benefit' |
    'supervisor_recommendation' | 'supervisor_reason' | 'supervisor_remarks'
  >
}

export default function RequestTransferForm(p: Props) {
  const isRevise = p.mode === 'revise' && !!p.initialRequest
  const init = p.initialRequest
  // Server-computed (app/dashboard/layout.tsx), not a fresh clock read here —
  // a guard's phone clock can be skewed and this seeds a real submitted-date
  // record. See lib/datetime/today-context.tsx.
  const today = useToday()

  const [pending, startTransition] = useTransition()
  const [error, setError] = useState<string | null>(null)

  const [dateSubmitted, setDS]            = useState(init?.date_submitted ?? today)
  const [effectiveDate, setEffective]     = useState(init?.start_date ?? '')
  const [reason, setReason]               = useState(init?.reason ?? '')
  const [letterState, setLetterState]     = useState<{ url: string | null; pending: boolean; hasError: boolean }>({ url: null, pending: false, hasError: false })
  const [addressChanged, setAddrChanged]  = useState<boolean | null>(null)
  const [newAddress, setNewAddress]       = useState('')
  const [performanceRating, setRating]    = useState<number>(0)  // 0 = unrated
  const [rec, setRec]                     = useState<SupervisorRecommendation | ''>(init?.supervisor_recommendation ?? '')
  const [recReason, setRecReas]           = useState(init?.supervisor_reason ?? '')
  const [remarks, setRemarks]             = useState(init?.supervisor_remarks ?? '')

  // ── Draft autosave (PWA PR4c) ────────────────────────────────────────────
  const [draftDismissed, setDraftDismissed] = useState(false)
  const { restored, restoredAt, clear: clearDraft } = useControlledDraft(
    { reason, rec_reason: recReason, remarks },
    {
      storageKey: draftKey('gr-transfer', p.userId, p.guardId),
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
    if (!dateSubmitted)                                  { setError('Date submitted is required'); return }
    if (!effectiveDate)                                  { setError('Effective date is required'); return }
    if (!reason)                                         { setError('Reason is required'); return }

    if (!isRevise) {
      if (letterState.pending) { setError('Your letter is still uploading — wait, then submit.'); return }
      if (letterState.hasError) { setError('The letter failed to upload — retry or remove it.'); return }
      if (!letterState.url) { setError('Request letter is required'); return }
      if (addressChanged === null)                         { setError('Please indicate whether the guard\'s address has changed'); return }
      if (addressChanged === true && !newAddress.trim())   { setError('New address is required when address has changed'); return }
      if (performanceRating < 1 || performanceRating > 5)  { setError('Performance rating (1-5 stars) is required'); return }
      if (!rec)                                            { setError('Recommendation is required'); return }
      if ((rec === 'no' || rec === 'for_revision') && !recReason) { setError('Reason required for No / For Revision'); return }
    }

    startTransition(async () => {
      if (isRevise && init) {
        const res = await resubmitFlaggedRequest({
          request_id: init.id,
          start_date: effectiveDate,
          end_date:   null,  // transfer has no end_date; server enforces
          reason,
        })
        if (!res.ok) { setError(res.error); return }
        clearDraft()
        p.onSuccess()
        return
      }

      const res = await submitGuardRequest({
        request_type:              'transfer',
        subject_guard_id:          p.guardId,
        detachment_id:             p.detachmentId,
        start_date:                effectiveDate,
        end_date:                  null,           // Transfer has no end date
        date_submitted:            dateSubmitted,
        reason,
        location_during_leave:     null,
        request_letter_url:        letterState.url!,
        proof_ticket_url:          null,
        guard_address_changed:     addressChanged,
        guard_new_address:         addressChanged ? newAddress.trim() : null,
        guard_performance_rating:  performanceRating,
        supervisor_recommendation: rec as SupervisorRecommendation,
        supervisor_reason:         recReason || null,
        supervisor_remarks:        remarks || null,
      })
      if (!res.ok) { setError(res.error); return }
      clearDraft()
      p.onSuccess()
    })
  }

  const transferExtrasComplete =
    addressChanged !== null &&
    (addressChanged === false || newAddress.trim().length > 0) &&
    performanceRating >= 1

  const currentStep = isRevise
    ? (effectiveDate && reason ? 4 : 1)
    : rec ? 4 : transferExtrasComplete ? 3 : letterState.url && effectiveDate ? 2 : 1

  const isPendingEdit = isRevise && init?.status === 'pending'
  const title = !isRevise
    ? 'Request Transfer'
    : isPendingEdit
      ? 'Edit Pending Transfer'
      : 'Revise Flagged Transfer'
  const submitLabel = !isRevise
    ? undefined
    : isPendingEdit
      ? 'Save Changes'
      : 'Resubmit to Admin'

  return (
    <RequestFormShell
      requestType="transfer"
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
                  Editing your pending request. Only <b>effective date</b> and <b>reason</b> are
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
            <FieldRow label="From detachment">
              <input type="text" value={p.detachmentLabel} readOnly
                     className={input + ' bg-slate-50 text-slate-600 cursor-not-allowed'} />
            </FieldRow>
            <FieldRow label="Effective date" required>
              <input type="date" value={effectiveDate} onChange={(e) => setEffective(e.target.value)} className={input} />
            </FieldRow>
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
        detachment: effectiveDate ? (
          // Transfer: omit the headcount projection — we're moving the
          // guard *off* this detachment, not blocking a date range.
          <DetachmentDetailsPanel detachmentId={p.detachmentId} startDate={effectiveDate} endDate={effectiveDate} subjectGuardId={p.guardId} hideProjection={true} />
        ) : (
          <div className="text-xs text-slate-400 italic">Fill in the effective date to see detachment context.</div>
        ),
        guard: (
          <div className="space-y-3">
            <GuardDetailsPanel guardId={p.guardId} requestType="transfer" />

            {!isRevise && (
              <>
                {/* Transfer-specific extras. The "address on file" row is
                    intentionally omitted — that data isn't stored anywhere
                    yet, so we go straight to the question. */}
                <div className="px-3 py-2 bg-white border border-slate-200 rounded-md space-y-2">
                  <div className="text-[10px] uppercase tracking-wide font-bold text-slate-500">
                    Has the guard&apos;s address changed since hire? <span className="text-rose-500">*</span>
                  </div>
                  <div className="flex items-center gap-2">
                    <PillButton selected={addressChanged === true}  onClick={() => setAddrChanged(true)}>Yes</PillButton>
                    <PillButton selected={addressChanged === false} onClick={() => { setAddrChanged(false); setNewAddress('') }}>No</PillButton>
                  </div>
                  {addressChanged === true && (
                    <div>
                      <label className="block text-[10px] uppercase tracking-wide font-bold text-slate-500 mb-1">
                        New address <span className="text-rose-500">*</span>
                      </label>
                      <textarea rows={2} value={newAddress} onChange={(e) => setNewAddress(e.target.value)}
                                placeholder="House #, Street, Barangay, City, Province"
                                className={input + ' resize-none'} />
                    </div>
                  )}
                </div>

                <div className="px-3 py-2 bg-white border border-slate-200 rounded-md">
                  <div className="text-[10px] uppercase tracking-wide font-bold text-slate-500 mb-1">
                    Performance rating <span className="text-rose-500">*</span>
                  </div>
                  <div className="flex items-center gap-1">
                    {[1, 2, 3, 4, 5].map((n) => {
                      const filled = n <= performanceRating
                      return (
                        <button key={n} type="button" onClick={() => setRating(n)}
                                className={`p-0.5 hover:scale-110 transition-transform ${TAP_ICON_MD}`}
                                aria-label={`Rate ${n} of 5`}>
                          <Star size={22}
                                className={filled ? 'text-yellow-400' : 'text-slate-300'}
                                fill={filled ? 'currentColor' : 'none'} />
                        </button>
                      )
                    })}
                    <span className="ml-2 text-xs text-slate-500">
                      {performanceRating === 0 ? 'Not rated' : `${performanceRating} / 5`}
                    </span>
                  </div>
                </div>
              </>
            )}
          </div>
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

function PillButton({ selected, onClick, children }: { selected: boolean; onClick: () => void; children: React.ReactNode }) {
  return (
    <button type="button" onClick={onClick}
            className={`px-4 py-2.5 sm:px-3 sm:py-1 rounded-full text-xs font-medium border transition-colors ${TAP_SM} ${
              selected
                ? 'bg-blue-600 border-blue-600 text-white'
                : 'bg-white border-slate-300 text-slate-700 hover:bg-slate-50'
            }`}>
      {children}
    </button>
  )
}
