'use client'

import { useCallback, useEffect, useState, useTransition } from 'react'
import { useControlledDraft } from '@/lib/forms/use-controlled-draft'
import { draftKey } from '@/lib/forms/draft-storage'
import RestoredDraftBanner from '@/components/forms/RestoredDraftBanner'
import Link from 'next/link'
import FormShell from './shared/FormShell'
import { daysInclusive } from './shared/form-validation'
import type { MovementFormProps } from './shared/form-types'
import { createClient } from '@/lib/supabase/client'
import BasicInfoTab from './rbtd/BasicInfoTab'
import PolicyScreeningTab from './rbtd/PolicyScreeningTab'
import DisciplineEndorsementTab from './rbtd/DisciplineEndorsementTab'
import type { ActiveLeave } from './rbtd/types'
import type { SlotState, ScreeningBundle, ScreeningConfig } from './shared/ScreeningCriteria'
import { EMPTY_SLOT } from './shared/ScreeningCriteria'
import { countRbtdViolations, mapLeaveTypeForCompliance } from '@/lib/leave/compliance'

import { isoToPhtLocal, todayPHT, addDaysPHT } from '@/lib/datetime/pht'
import { useToday } from '@/lib/datetime/today-context'
import { MOVEMENT_LABEL } from '@/lib/movements/labels'
import { whenStreamSettled } from '@/lib/ui/stream-settled'
import {
  fetchDutyCountBeforeLeave,
  fetchSameTypeLeaveCount30d,
} from './rbtd/decision-support-actions'
import { storedAttachmentHref } from '@/lib/movements/attachment-ref'

// Stored instant → the PHT wall-clock an <input type="datetime-local"> wants.
// Thin wrapper over the canonical helper so the loose `unknown` shape the
// `initial` record hands us stays accepted at the call sites below.
const toDtLocal = (v: unknown): string => isoToPhtLocal(typeof v === 'string' ? v : null)

export default function RequestBackToDutyForm({ guard, detachments, audience, onClose, onSubmit, availableTypes, onTypeChange, initial, editingId, userId, canEditSectionC: canEditSectionCProp }: MovementFormProps) {
  const [pending, startTransition] = useTransition()
  const [error, setError] = useState<string | null>(null)
  // The open request a refusal names (admin filers only); cleared on the next submit so a later refusal never shows a stale link.
  const [openRbtdId, setOpenRbtdId] = useState<string | null>(null)

  const isEditing = !!editingId

  const [detachmentId, setDetachmentId] = useState(
    (initial?.detachment_id as string | undefined) ?? guard.detachment_id ?? '',
  )
  const today = useToday()
  const [requestDate, setRequestDate] = useState(
    (initial?.effective_date as string | undefined) ?? today,
  )
  const [reason, setReason] = useState((initial?.notes as string | undefined) ?? '')

  // Loaded async from active leave movement (SL/EL/Pat/Mat).
  const [activeLeave, setActiveLeave] = useState<ActiveLeave>(null)
  // R4-B2, R5-B1: where the leave lookup stands. Submit is allowed only once it succeeded (a lookup that found no leave is a success): until then,
  // and after a failure, the screening answers a leave carries are not pre-filled, and sending the false defaults would record false answers.
  const [leaveLookup, setLeaveLookup] = useState<'pending' | 'ok' | 'failed'>('pending')
  const [thirdDayCount, setThirdDayCount] = useState<number | null>(null)
  const [slEl30dCount, setSlEl30dCount] = useState<number | null>(null)
  const [sameTypeCount30d, setSameTypeCount30d] = useState<number>(0)
  const [dutyCountBefore, setDutyCountBefore] = useState(
    (initial?.rbtd_duty_count_before_leave as string | undefined) ?? '',
  )

  // Editable screening
  const [timeTexted, setTimeTexted] = useState(toDtLocal(initial?.rbtd_time_texted_supv))
  const [timeCalled, setTimeCalled] = useState(toDtLocal(initial?.rbtd_time_called_supv))
  const [proofPresentedBool, setProofPresentedBool] = useState(
    (initial?.rbtd_proof_presented_bool as boolean | undefined) ?? false,
  )
  const [existingProofAttachmentUrl, setExistingProofAttachmentUrl] = useState<string | null>(
    (initial?.rbtd_proof_attachment_url as string | null | undefined) ?? null,
  )
  const [recommendation, setRecommendation] = useState<'back_to_duty' | 'do_not_return'>(
    (initial?.rbtd_recommendation as 'back_to_duty' | 'do_not_return' | undefined) ?? 'back_to_duty',
  )

  // Return-to-work readiness checks
  const [uniformPpeOk, setUniformPpeOk] = useState(
    (initial?.rbtd_uniform_ppe_ok as boolean | undefined) ?? false,
  )
  const [groomingOk, setGroomingOk] = useState(
    (initial?.rbtd_grooming_ok as boolean | undefined) ?? false,
  )

  // Criterion 1 — Texted supervisor. "Person who received it" is now free text
  // (the old uuid picker was unreliable — see migration). Editing reads the
  // text column; a new RBTD pre-fills from the original leave (carry-over).
  const [textedSupv, setTextedSupv] = useState(
    (initial?.rbtd_texted_supv as boolean | undefined) ?? false,
  )
  const [textedPersonName, setTextedPersonName] = useState<string>(
    (initial?.rbtd_texted_person_name as string | null | undefined) ?? '',
  )
  const [existingTextedAttachmentUrl, setExistingTextedAttachmentUrl] = useState<string | null>(
    (initial?.rbtd_texted_attachment_url as string | null | undefined) ?? null,
  )

  // Criterion 2 — Called supervisor
  const [calledSupv, setCalledSupv] = useState(
    (initial?.rbtd_called_supv as boolean | undefined) ?? false,
  )
  const [calledPersonName, setCalledPersonName] = useState<string>(
    (initial?.rbtd_called_person_name as string | null | undefined) ?? '',
  )
  const [existingCalledAttachmentUrl, setExistingCalledAttachmentUrl] = useState<string | null>(
    (initial?.rbtd_called_attachment_url as string | null | undefined) ?? null,
  )

  // Whether the screening criteria were pre-filled from the original leave
  // filing (carry-over) — drives the explanatory note + "from leave" labels.
  const [carriedFromLeave, setCarriedFromLeave] = useState(false)

  // Discipline endorsement (Tab 3)
  const [iasRecordId, setIasRecordId] = useState<string | null>(
    (initial?.rbtd_ias_record_id as string | null | undefined) ?? null,
  )
  const existingGuardExplanationHref = storedAttachmentHref(editingId, 'rbtd_guard_explanation_url', initial?.rbtd_guard_explanation_url)

  const [eligibleHazardPay, setEligibleHazardPay] = useState(
    (initial?.rbtd_eligible_hazard_pay as boolean | undefined) ?? false,
  )
  const existingAtdAttachmentHref = storedAttachmentHref(editingId, 'rbtd_atd_attachment_url', initial?.rbtd_atd_attachment_url)

  // Slot states for the five eager-upload attachment uploaders
  const [textedAttachment, setTextedAttachment] = useState<SlotState>(EMPTY_SLOT)
  const [calledAttachment, setCalledAttachment] = useState<SlotState>(EMPTY_SLOT)
  const [proofAttachment, setProofAttachment] = useState<SlotState>(EMPTY_SLOT)
  const [guardExplState, setGuardExplState] = useState<SlotState>(EMPTY_SLOT)
  const [atdState, setAtdState] = useState<SlotState>(EMPTY_SLOT)

  const [returnToOfficeAt, setReturnToOfficeAt] = useState(
    toDtLocal(initial?.rbtd_return_to_office_at),
  )
  const [priorAwol, setPriorAwol] = useState(false)

  // Whether the current user has discipline-staff authority to fill Section C.
  // Passed from the parent server component via the canEditSectionC prop so no
  // classification logic ships to the browser. Defaults to false (safe: Section C
  // edit also requires commander_signed_at to be set in IasFormSheet).
  const canEditSectionC = canEditSectionCProp ?? false

  // Per-autofill error state — set when any of the three parallel fetches fails.
  const [autofillErrors, setAutofillErrors] = useState<{
    dutyCount?: string | null
    sameType?: string | null
    slEl?: string | null
  }>({})

  // ── Draft autosave (PWA PR4c — controlled path) ─────────────────────────────
  // Only the carry-over-independent, empty/false-default fields are snapshotted
  // so isPristine-skip stays honest (merely opening the form never writes a
  // draft). The screening criteria carry over from the original leave on open,
  // so they're protected separately; recommendation/dutyCountBefore have
  // non-empty defaults and are excluded.
  const [draftDismissed, setDraftDismissed] = useState(false)
  const { restored, restoredAt, clear: clearDraft } = useControlledDraft(
    {
      reason,
      returnToOfficeAt,
      uniformPpeOk,
      groomingOk,
      eligibleHazardPay,
    },
    {
      storageKey: draftKey('rbtd', userId, `${guard.id}:${activeLeave?.id ?? 'none'}`),
      enabled: !!userId && !!activeLeave?.id && !editingId,
      debounceMs: 750,
    },
  )
  // Apply the restored snapshot once. Runs after the carry-over effect (which
  // also keys on activeLeave resolving), so a stored draft overrides carry-over.
  useEffect(() => {
    if (!restored) return
    if (typeof restored.reason === 'string') setReason(restored.reason)
    if (typeof restored.returnToOfficeAt === 'string') setReturnToOfficeAt(restored.returnToOfficeAt)
    if (typeof restored.uniformPpeOk === 'boolean') setUniformPpeOk(restored.uniformPpeOk)
    if (typeof restored.groomingOk === 'boolean') setGroomingOk(restored.groomingOk)
    if (typeof restored.eligibleHazardPay === 'boolean') setEligibleHazardPay(restored.eligibleHazardPay)
  }, [restored])
  function discardDraft() {
    clearDraft()
    setReason('')
    setReturnToOfficeAt('')
    setUniformPpeOk(false)
    setGroomingOk(false)
    setEligibleHazardPay(false)
    setDraftDismissed(true)
  }
  // ── End draft autosave ──────────────────────────────────────────────────────

  // Runs only the three parallel autofill fetches (step 4 of the load effect).
  // Exposed so BasicInfoTab can trigger a retry without re-fetching active leave.
  // Takes the active leave snapshot as params so the callback stays stable
  // (doesn't close over `activeLeave` state which would change after every set).
  const runAutofills = useCallback(async (opts: {
    guardId: string
    leaveId: string
    leaveMovementType: string
    effectiveDate: string | null
  }) => {
    const supabase = createClient()
    const past30 = addDaysPHT(todayPHT(), -30)
    const [slElRes, sameTypeRes, prevDutyRes] = await Promise.allSettled([
      (supabase as any)
        .from('guard_movement_reports')
        .select('id', { count: 'exact', head: true })
        .eq('guard_id', opts.guardId)
        .eq('review_status', 'acknowledged')
        .in('movement_type', ['on_sick_leave', 'on_emergency_leave'])
        .gte('effective_date', past30)
        .neq('id', opts.leaveId)
        .then(({ count }: { count: number | null }) => count ?? 0),
      fetchSameTypeLeaveCount30d(opts.guardId, opts.leaveMovementType, opts.leaveId),
      opts.effectiveDate
        ? fetchDutyCountBeforeLeave(opts.guardId, opts.effectiveDate)
        : Promise.resolve(0),
    ])

    const errs: { dutyCount?: string | null; sameType?: string | null; slEl?: string | null } = {}

    if (slElRes.status === 'fulfilled') {
      setSlEl30dCount(slElRes.value)
    } else {
      errs.slEl = String((slElRes.reason as Error)?.message ?? slElRes.reason ?? 'Failed to load')
    }

    if (sameTypeRes.status === 'fulfilled') {
      setSameTypeCount30d(sameTypeRes.value)
    } else {
      errs.sameType = String((sameTypeRes.reason as Error)?.message ?? sameTypeRes.reason ?? 'Failed to load')
    }

    if (prevDutyRes.status === 'fulfilled') {
      setDutyCountBefore(prev => prev || String(prevDutyRes.value))
    } else {
      errs.dutyCount = String((prevDutyRes.reason as Error)?.message ?? prevDutyRes.reason ?? 'Failed to load')
    }

    setAutofillErrors(errs)
  }, []) // eslint-disable-line react-hooks/exhaustive-deps

  // Stable retry callback for BasicInfoTab — reads current activeLeave state.
  // Resets errors before re-running so stale messages don't linger.
  const refetchAutofills = useCallback(() => {
    if (!activeLeave) return
    setAutofillErrors({})
    runAutofills({
      guardId: guard.id,
      leaveId: activeLeave.id,
      leaveMovementType: activeLeave.movement_type,
      effectiveDate: activeLeave.effective_date,
    })
  }, [activeLeave, guard.id, runAutofills])

  useEffect(() => {
    let cancelled = false
    const supabase = createClient()
    ;(async () => {
      // 1. the guard's active leave (applied SL/EL/Pat/Mat, the last applied in application order, not closed by a
      // closer applied after it): the one rule the database derives for gm_submit_movement, read through the
      // same DEFINER function so a supervisor sees what the server will judge. A failed read is not "no leave":
      // nothing is pre-filled and the filer is told.
      const { data: leave, error: leaveError } = await (supabase as any).rpc('gm_rbtd_active_leave', { p_guard: guard.id })
      if (cancelled) return

      if (leaveError) {
        setLeaveLookup('failed')
        setActiveLeave(null)
        setThirdDayCount(0)
        setError("Couldn't load this guard's leave. Close and reopen the form to try again.")
        return
      }
      setLeaveLookup('ok')
      if (!leave) {
        setActiveLeave(null)
        setThirdDayCount(0)
        return
      }

      // Compute durationDays in JS — Phase 3 compliance helpers consume
      // this as a stable field on ActiveLeave rather than recomputing.
      const effectiveDate = (leave as any).effective_date as string
      const expectedReturn = (leave as any).expected_return as string | null
      const durationDays = expectedReturn
        ? Math.max(1, Math.ceil(
            (new Date(expectedReturn).getTime() - new Date(effectiveDate).getTime())
            / (1000 * 60 * 60 * 24)
          ))
        : 0

      setActiveLeave({
        id: (leave as any).id,
        movement_type: (leave as any).movement_type,
        effective_date: effectiveDate,
        expected_return: expectedReturn,
        detachment_id: (leave as any).detachment_id ?? null,
        durationDays,
      })

      // Carry-over: pre-fill the four criteria from the original leave filing.
      // Only on a NEW RBTD — when editing, the criteria come from the RBTD
      // row's own rbtd_* columns (already seeded into state). The draft-restore
      // effect runs after this and overrides any field the user had edited.
      if (!editingId) {
        const lv = leave as any
        // Only carry over when the leave actually captured something — leaves
        // filed before this feature were backfilled to all-false/blank, so
        // they have nothing meaningful to pre-fill (and showing the "pre-filled
        // from leave" note over blank fields would mislead).
        const hasScr =
          lv.scr_texted_supv === true || lv.scr_called_supv === true ||
          lv.scr_proof_presented === true ||
          !!lv.scr_texted_person || !!lv.scr_called_person ||
          !!lv.scr_texted_attachment_url || !!lv.scr_called_attachment_url ||
          !!lv.scr_proof_attachment_url
        if (hasScr) {
          setTextedSupv(!!lv.scr_texted_supv)
          if (lv.scr_texted_at) setTimeTexted(toDtLocal(lv.scr_texted_at))
          setTextedPersonName(lv.scr_texted_person ?? '')
          setExistingTextedAttachmentUrl(lv.scr_texted_attachment_url ?? null)
          setCalledSupv(!!lv.scr_called_supv)
          if (lv.scr_called_at) setTimeCalled(toDtLocal(lv.scr_called_at))
          setCalledPersonName(lv.scr_called_person ?? '')
          setExistingCalledAttachmentUrl(lv.scr_called_attachment_url ?? null)
          setProofPresentedBool(!!lv.scr_proof_presented)
          setExistingProofAttachmentUrl(lv.scr_proof_attachment_url ?? null)
          setCarriedFromLeave(true)
        }
      }

      // 3. count 3rd-day calls against this leave
      const { count: callCount } = await (supabase as any)
        .from('leave_3rd_day_status')
        .select('id', { count: 'exact', head: true })
        .eq('parent_movement_id', (leave as any).id)
        .eq('guard_id', guard.id)
      if (cancelled) return
      setThirdDayCount(callCount ?? 0)

      // 4. count SL/EL + same-type in past 30 days, and duty count before leave
      if (!cancelled) {
        // runAutofills handles its own state + error capture; cancellation after
        // this point is best-effort (the Promise.allSettled can't be aborted).
        // Two of its three reads are Server Actions: not before the page has
        // finished streaming in (lib/ui/stream-settled.ts).
        const leaveRow = leave as any
        void whenStreamSettled().then(() => {
          if (cancelled) return
          void runAutofills({
            guardId: guard.id,
            leaveId: leaveRow.id,
            leaveMovementType: leaveRow.movement_type,
            effectiveDate,
          })
        })
      }

      // 5. priorAwol — has the guard ever had an acknowledged AWOL movement?
      const { data: priorAwolRow } = await (supabase as any)
        .from('guard_movement_reports')
        .select('id')
        .eq('guard_id', guard.id)
        .eq('movement_type', 'awol_confirmed')
        .eq('review_status', 'acknowledged')
        .order('effective_date', { ascending: false })
        .limit(1)
        .maybeSingle()
      if (cancelled) return
      setPriorAwol(!!priorAwolRow)
    })()

    return () => { cancelled = true }
  }, [guard.id, editingId, runAutofills])

  const flagMissingThirdDay = thirdDayCount === 0 && activeLeave !== null
  const sameTypeLabel = activeLeave
    ? `${MOVEMENT_LABEL[activeLeave.movement_type] ?? 'Leave'} (past 30d)`
    : 'Same-type leave (past 30d)'
  const leaveDuration = activeLeave?.expected_return && activeLeave.effective_date
    ? daysInclusive(activeLeave.effective_date, activeLeave.expected_return)
    : 0

  const violationCount = countRbtdViolations({
    textedSupv,
    calledSupv,
    thirdDayActualCount: thirdDayCount ?? 0,
    leaveDurationDays: activeLeave?.durationDays ?? 0,
    leaveType: mapLeaveTypeForCompliance(activeLeave?.movement_type ?? null),
    proofPresented: proofPresentedBool,
  })
  const showDisciplineTab = violationCount > 0 || priorAwol

  // ── Screening criteria bundle + config for the shared component ─────────────
  const mappedLeave = mapLeaveTypeForCompliance(activeLeave?.movement_type ?? null)
  const screeningLeaveType = mappedLeave === 'other' ? null : mappedLeave
  const screeningAttachmentsPending = [textedAttachment, calledAttachment, proofAttachment].some((s) => s.pending)
  const screeningAttachmentsHaveError = [textedAttachment, calledAttachment, proofAttachment].some((s) => s.hasError)

  const screeningBundle: ScreeningBundle = {
    textedSupv, setTextedSupv,
    textedAt: timeTexted, setTextedAt: setTimeTexted,
    textedPerson: textedPersonName, setTextedPerson: setTextedPersonName,
    textedAttachment, setTextedAttachment,
    calledSupv, setCalledSupv,
    calledAt: timeCalled, setCalledAt: setTimeCalled,
    calledPerson: calledPersonName, setCalledPerson: setCalledPersonName,
    calledAttachment, setCalledAttachment,
    proofPresented: proofPresentedBool, setProofPresented: setProofPresentedBool,
    proofAttachment, setProofAttachment,
    attachmentsPending: screeningAttachmentsPending,
    attachmentsHaveError: screeningAttachmentsHaveError,
  }
  // Existing screening attachments come from the ORIGINAL LEAVE (carry-over: its scr_* columns, read through the leave's movement id) or from
  // this RBTD row itself (editing: its rbtd_* columns). The stored value is never an href: the viewing route authorises and signs it.
  const existingScreeningHref = (slot: 'texted' | 'called' | 'proof', stored: string | null) =>
    carriedFromLeave && !isEditing
      ? storedAttachmentHref(activeLeave?.id, `scr_${slot}_attachment_url`, stored)
      : storedAttachmentHref(editingId, `rbtd_${slot}_attachment_url`, stored)
  const screeningConfig: ScreeningConfig = {
    showThirdDay: mappedLeave === 'sick' || mappedLeave === 'emergency',
    showViolationBanner: true,
    guardId: guard.id,
    thirdDayParentMovementId: activeLeave?.id ?? null,
    leaveType: screeningLeaveType,
    thirdDayCount,
    leaveDurationDays: activeLeave?.durationDays ?? 0,
    flagMissingThirdDay,
    existingTextedAttachmentHref: existingScreeningHref('texted', existingTextedAttachmentUrl),
    existingCalledAttachmentHref: existingScreeningHref('called', existingCalledAttachmentUrl),
    existingProofAttachmentHref: existingScreeningHref('proof', existingProofAttachmentUrl),
    existingFromLeave: carriedFromLeave && !isEditing,
    note: carriedFromLeave && !isEditing
      ? 'These 4 criteria were pre-filled from the original leave filing. Update them as needed for this back-to-duty request.'
      : null,
    userId,
    attachmentFolders: {
      texted: 'guard-movements/rbtd_texted_attachment',
      called: 'guard-movements/rbtd_called_attachment',
      proof: 'guard-movements/rbtd_proof_attachment',
    },
  }

  const disciplineSlots = [guardExplState, atdState]
  const anyAttachmentPending = screeningBundle.attachmentsPending || disciplineSlots.some((s) => s.pending)
  const anyAttachmentError = screeningBundle.attachmentsHaveError || disciplineSlots.some((s) => s.hasError)

  function submit() {
    if (leaveLookup !== 'ok') return // pending: nothing to send yet; failed: the warning stays; the button is disabled too
    setError(null)
    setOpenRbtdId(null)
    if (!detachmentId) { setError('Detachment is required'); return }
    if (!requestDate)  { setError('Request date is required'); return }
    if (!recommendation) { setError('Recommendation is required'); return }

    const fd = new FormData()
    if (editingId) fd.set('id', editingId)
    fd.set('guardId',        guard.id)
    fd.set('detachmentId',   detachmentId)
    fd.set('movementType',   'request_back_to_duty')
    fd.set('effectiveDate',  requestDate)
    fd.set('notes',          reason)

    if (activeLeave) {
      fd.set('rbtdLeaveType',     activeLeave.movement_type)
      if (activeLeave.effective_date)  fd.set('rbtdLeaveStart', activeLeave.effective_date)
      if (activeLeave.expected_return) fd.set('rbtdLeaveEnd',   activeLeave.expected_return)
      fd.set('rbtdLeaveReason',   reason)
    }
    fd.set('rbtdDutyCountBeforeLeave', dutyCountBefore)
    if (slEl30dCount != null)  fd.set('rbtdSlElCount30d', String(slEl30dCount))
    if (timeTexted)            fd.set('rbtdTimeTextedSupv', timeTexted)
    if (timeCalled)            fd.set('rbtdTimeCalledSupv', timeCalled)
    if (thirdDayCount != null) fd.set('rbtdThirdDayUpdateCount', String(thirdDayCount))
    fd.set('rbtd_proof_presented_bool', String(proofPresentedBool))
    fd.set('rbtdRecommendation', recommendation)
    fd.set('rbtd_uniform_ppe_ok', String(uniformPpeOk))
    fd.set('rbtd_grooming_ok', String(groomingOk))
    fd.set('rbtd_texted_supv', String(textedSupv))
    fd.set('rbtd_texted_person_name', textedPersonName)
    fd.set('rbtd_called_supv', String(calledSupv))
    fd.set('rbtd_called_person_name', calledPersonName)
    fd.set('rbtd_eligible_hazard_pay', String(eligibleHazardPay))
    if (returnToOfficeAt) fd.set('rbtd_return_to_office_at', returnToOfficeAt)
    if (iasRecordId) fd.set('rbtd_ias_record_id', iasRecordId)

    startTransition(async () => {
      if (anyAttachmentPending) {
        setError('An attachment is still uploading — wait, then submit.')
        return
      }
      if (anyAttachmentError) {
        setError('An attachment failed to upload — retry or remove it.')
        return
      }

      if (screeningBundle.textedAttachment.url) fd.set('rbtd_texted_attachment_url', screeningBundle.textedAttachment.url)
      if (screeningBundle.calledAttachment.url) fd.set('rbtd_called_attachment_url', screeningBundle.calledAttachment.url)
      if (screeningBundle.proofAttachment.url)  fd.set('rbtd_proof_attachment_url', screeningBundle.proofAttachment.url)
      if (guardExplState.url) fd.set('rbtd_guard_explanation_url', guardExplState.url)
      if (atdState.url)       fd.set('rbtd_atd_attachment_url', atdState.url)

      const res = await onSubmit(fd)
      if (!res.ok) {
        setError(res.error ?? 'Failed')
        setOpenRbtdId(res.openRbtdId ?? null)
      } else {
        clearDraft()
      }
    })
  }

  return (
    <FormShell
      movementType="request_back_to_duty"
      banner={restoredAt !== null && !draftDismissed
        ? <RestoredDraftBanner savedAt={restoredAt} onDiscard={discardDraft} />
        : null}
      guardName={guard.full_name}
      guardSubtitle={[guard.guard_code, guard.guard_position].filter(Boolean).join(' · ') || undefined}
      pending={pending}
      errorMessage={error}
      errorAction={openRbtdId ? (
        <>
          {' '}
          {/* tap-ok: inline prose link at the end of the refusal sentence — a 44px box would break the line */}
          <Link href={`/dashboard/admin/deployment/guard-movement/${openRbtdId}`} className="font-medium underline">Open it</Link>
        </>
      ) : undefined}
      onClose={onClose}
      onSubmit={submit}
      canSubmit={!anyAttachmentPending && !anyAttachmentError && leaveLookup === 'ok'}
      availableTypes={isEditing ? undefined : availableTypes}
      onTypeChange={onTypeChange}
      inline={isEditing}
      primaryLabel={isEditing ? 'Save Changes' : 'Submit RBTD Request'}
      duplicateCheck={{ guardId: guard.id, effectiveDate: requestDate, detachmentId }}
      audienceFootnote={isEditing
        ? 'Editing an existing Request Back to Duty report. The status is unchanged — change it in the Review section below.'
        : audience === 'admin'
        ? 'Request Back to Duty is supervisor / SA / guard only — admin should approve via the existing acknowledge flow.'
        : 'Will be forwarded to admin for review. Guard status updates only after admin acknowledges the report.'}
      tabs={[
        {
          key: 'main',
          label: 'Basic Info',
          body: (
            <BasicInfoTab
              detachmentId={detachmentId}
              setDetachmentId={setDetachmentId}
              detachments={detachments}
              dutyCountBefore={dutyCountBefore}
              setDutyCountBefore={setDutyCountBefore}
              slEl30dCount={slEl30dCount}
              sameTypeCount30d={sameTypeCount30d}
              sameTypeLabel={sameTypeLabel}
              requestDate={requestDate}
              setRequestDate={setRequestDate}
              recommendation={recommendation}
              setRecommendation={setRecommendation}
              reason={reason}
              setReason={setReason}
              activeLeave={activeLeave}
              thirdDayCount={thirdDayCount}
              uniformPpeOk={uniformPpeOk}
              setUniformPpeOk={setUniformPpeOk}
              groomingOk={groomingOk}
              setGroomingOk={setGroomingOk}
              autofillErrors={autofillErrors}
              refetchAutofills={refetchAutofills}
            />
          ),
        },
        {
          key: 'screening',
          label: 'Screening',
          body: (
            <PolicyScreeningTab
              activeLeave={activeLeave}
              leaveDuration={leaveDuration}
              bundle={screeningBundle}
              config={screeningConfig}
            />
          ),
        },
        ...(showDisciplineTab ? [{
          key: 'discipline',
          label: 'Discipline Endorsement',
          body: (
            <DisciplineEndorsementTab
              guardId={guard.id}
              activeLeave={activeLeave}
              iasRecordId={iasRecordId}
              setIasRecordId={setIasRecordId}
              userId={userId}
              onGuardExplanationState={setGuardExplState}
              existingGuardExplanationHref={existingGuardExplanationHref}
              eligibleHazardPay={eligibleHazardPay}
              setEligibleHazardPay={setEligibleHazardPay}
              onAtdAttachmentState={setAtdState}
              existingAtdAttachmentHref={existingAtdAttachmentHref}
              returnToOfficeAt={returnToOfficeAt}
              setReturnToOfficeAt={setReturnToOfficeAt}
              violationCount={violationCount}
              priorAwol={priorAwol}
              canEditSectionC={canEditSectionC}
            />
          ),
        }] : []),
      ]}
    />
  )
}
