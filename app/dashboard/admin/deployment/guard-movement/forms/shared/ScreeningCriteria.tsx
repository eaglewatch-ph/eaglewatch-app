'use client'

import { useEffect, useRef, useState } from 'react'
import { Switch } from '@/components/ui/switch'
import { inputCls } from './FormShell'
import { TAP_MD, TAP_ICON_MD, TAP_SLOP_FIXED_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import EagerUploader from '@/components/reports/EagerUploader'
import {
  Tooltip, TooltipContent, TooltipProvider, TooltipTrigger,
} from '@/components/ui/tooltip'
import ThirdDayUpdateModal from '../rbtd/ThirdDayUpdateModal'
import {
  countRbtdViolations,
  requiredThirdDayUpdates,
} from '@/lib/leave/compliance'

// ── Shared screening-criteria state ─────────────────────────────────────────
// The four policy-screening criteria captured both at leave-filing time
// (Sick / Emergency / Paternity / Maternity) and on the Request Back to Duty
// form. State is held by the host form (via `useScreeningCriteria`) so it can
// be threaded into payload submission + draft autosave. This component is the
// shared presentational layer.

export type SlotState = { url: string | null; pending: boolean; hasError: boolean }
export const EMPTY_SLOT: SlotState = { url: null, pending: false, hasError: false }

export type ScreeningBundle = {
  textedSupv: boolean
  setTextedSupv: (v: boolean) => void
  textedAt: string
  setTextedAt: (v: string) => void
  textedPerson: string
  setTextedPerson: (v: string) => void
  textedAttachment: SlotState
  setTextedAttachment: (s: SlotState) => void

  calledSupv: boolean
  setCalledSupv: (v: boolean) => void
  calledAt: string
  setCalledAt: (v: string) => void
  calledPerson: string
  setCalledPerson: (v: string) => void
  calledAttachment: SlotState
  setCalledAttachment: (s: SlotState) => void

  proofPresented: boolean
  setProofPresented: (v: boolean) => void
  proofAttachment: SlotState
  setProofAttachment: (s: SlotState) => void

  attachmentsPending: boolean
  attachmentsHaveError: boolean
}

// A 3rd-day update staged before the parent leave row exists (day-one filing
// on a brand-new SL/EL). Held in a local list by the host form; filed against
// the new leave id once `submitMovement` returns it. The attachment is uploaded
// eagerly in the modal, so only the finished URL is stored here.
export type PendingThirdDayUpdate = {
  reportDate: string
  conditionUpdate: string | null
  contactedBy: string | null
  attachmentUrl: string | null
}

export type ScreeningSeed = {
  textedSupv?: boolean | null
  textedAt?: string | null
  textedPerson?: string | null
  calledSupv?: boolean | null
  calledAt?: string | null
  calledPerson?: string | null
  proofPresented?: boolean | null
}

/** Host-form hook: owns all screening-criteria state (scalars + 3 eager-upload
 *  attachment slots). Leave forms seed it from their own columns; the RBTD form
 *  builds its bundle inline from its existing states. */
export function useScreeningCriteria(seed?: ScreeningSeed): ScreeningBundle {
  const [textedSupv, setTextedSupv] = useState<boolean>(seed?.textedSupv ?? false)
  const [textedAt, setTextedAt] = useState<string>(seed?.textedAt ?? '')
  const [textedPerson, setTextedPerson] = useState<string>(seed?.textedPerson ?? '')
  const [textedAttachment, setTextedAttachment] = useState<SlotState>(EMPTY_SLOT)

  const [calledSupv, setCalledSupv] = useState<boolean>(seed?.calledSupv ?? false)
  const [calledAt, setCalledAt] = useState<string>(seed?.calledAt ?? '')
  const [calledPerson, setCalledPerson] = useState<string>(seed?.calledPerson ?? '')
  const [calledAttachment, setCalledAttachment] = useState<SlotState>(EMPTY_SLOT)

  const [proofPresented, setProofPresented] = useState<boolean>(seed?.proofPresented ?? false)
  const [proofAttachment, setProofAttachment] = useState<SlotState>(EMPTY_SLOT)

  const slots = [textedAttachment, calledAttachment, proofAttachment]
  const attachmentsPending = slots.some((s) => s.pending)
  const attachmentsHaveError = slots.some((s) => s.hasError)

  return {
    textedSupv, setTextedSupv, textedAt, setTextedAt, textedPerson, setTextedPerson,
    textedAttachment, setTextedAttachment,
    calledSupv, setCalledSupv, calledAt, setCalledAt, calledPerson, setCalledPerson,
    calledAttachment, setCalledAttachment,
    proofPresented, setProofPresented,
    proofAttachment, setProofAttachment,
    attachmentsPending, attachmentsHaveError,
  }
}

/** Live count of 3rd-day updates filed against a parent leave movement.
 *  Returns 0 immediately when there is no parent (brand-new leave filing). */
export function useThirdDayCount(parentMovementId: string | null): number | null {
  const [count, setCount] = useState<number | null>(parentMovementId ? null : 0)
  useEffect(() => {
    if (!parentMovementId) { setCount(0); return }
    let cancelled = false
    ;(async () => {
      const { createClient } = await import('@/lib/supabase/client')
      const supabase = createClient()
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const { count: c } = await (supabase as any)
        .from('leave_3rd_day_status')
        .select('id', { count: 'exact', head: true })
        .eq('parent_movement_id', parentMovementId)
      if (!cancelled) setCount(c ?? 0)
    })()
    return () => { cancelled = true }
  }, [parentMovementId])
  return count
}

const CRITERION_HELP = {
  texted: 'Required: guard must text the supervisor before the start of their shift if they cannot report for duty. Acceptable proof: screenshot of text or Viber message with timestamp.',
  called: 'Required: guard must call the supervisor (voice call, not just text) to confirm. Acceptable proof: screenshot of call log or supervisor confirmation.',
  proof: 'Acceptable proof: for sick leave (SL), a photo and the receipt of the medicine; if sick for more than 3 days, also the checkup receipt and a Fit to Work (a medical certificate or a Fit to Work alone is not enough). Others: barangay incident report (EL), birth certificate (Pat), maternity medical certificate (Mat). Accepted formats: PDF or photo.',
} as const

function HelpHint({ id }: { id: keyof typeof CRITERION_HELP }) {
  return (
    <TooltipProvider delayDuration={150}>
      <Tooltip>
        <TooltipTrigger asChild>
          <button
            type="button"
            className={cn(TAP_ICON_MD, 'ml-1 rounded-full border border-gray-300 px-1.5 text-[10px] leading-none text-gray-500 hover:bg-gray-100')}
            aria-label="Help"
          >
            ?
          </button>
        </TooltipTrigger>
        <TooltipContent className="max-w-xs">
          <p className="text-xs">{CRITERION_HELP[id]}</p>
        </TooltipContent>
      </Tooltip>
    </TooltipProvider>
  )
}

function ExistingAttachmentLink({ href, fromLeave }: { href: string | null; fromLeave?: boolean }) {
  if (!href) return null
  return (
    <div className="mb-2 text-xs text-gray-600">
      {fromLeave ? 'From the original leave filing: ' : 'Current: '}
      {/* tap-ok: inline prose link mid-sentence — "Current: <a>view existing
          attachment</a> — uploading a new file below will replace it." inside
          a single text block; forcing 44px would break the sentence's flow */}
      <a href={href} target="_blank" rel="noopener noreferrer" className="text-blue-600 hover:underline">
        view existing attachment
      </a>
      {' — uploading a new file below will replace it.'}
    </div>
  )
}

export type ScreeningConfig = {
  /** Show Criterion 3 (3rd-day updates). False for Paternity/Maternity. */
  showThirdDay: boolean
  /** Show the "N of 4 violations" summary banner (RBTD return-evaluation only). */
  showViolationBanner: boolean
  guardId: string
  /** Parent leave movement the 3rd-day updates attach to. Null on a brand-new
   *  leave filing → the Add button is disabled with a "save first" hint. */
  thirdDayParentMovementId: string | null
  /** Leave type for the 3rd-day modal + violation math. */
  leaveType: 'sick' | 'emergency' | 'paternity' | 'maternity' | null
  thirdDayCount: number | null
  leaveDurationDays: number
  flagMissingThirdDay?: boolean
  existingTextedAttachmentHref?: string | null
  existingCalledAttachmentHref?: string | null
  existingProofAttachmentHref?: string | null
  /** True when the existing attachment URLs come from the original leave
   *  (RBTD carry-over) rather than this row. */
  existingFromLeave?: boolean
  /** Optional note shown above the criteria (e.g. RBTD carry-over hint). */
  note?: string | null
  /** Auth user id for the eager uploader storage path. */
  userId: string
  /** Per-slot storage folders (leave forms: guard-movements/scr_*; RBTD: guard-movements/rbtd_*). */
  attachmentFolders: { texted: string; called: string; proof: string }
  // ── Day-one pending 3rd-day updates ──────────────────────────────────────
  // Supplied only by a brand-new SL/EL leave filing (no parent movement yet).
  // When `onAddPendingThirdDay` is present AND there is no parent movement id,
  // Criterion 3 operates in "pending mode": updates collect into this local
  // list and are filed once the leave is saved. Absent on RBTD / edit flows.
  pendingThirdDay?: PendingThirdDayUpdate[]
  onAddPendingThirdDay?: (u: PendingThirdDayUpdate) => void
  onDeletePendingThirdDay?: (index: number) => void
}

export default function ScreeningCriteria({
  s, config,
}: {
  s: ScreeningBundle
  config: ScreeningConfig
}) {
  const [thirdDayModalOpen, setThirdDayModalOpen] = useState(false)

  // Numbering: Texted=1, Called=2, then 3rd-day=3 + Proof=4 (SL/EL) or Proof=3
  // (Pat/Mat, which skip the 3rd-day check-in).
  const proofNumber = config.showThirdDay ? 4 : 3

  // Pending mode: a brand-new SL/EL filing with no parent leave row yet, where
  // the host opted in by passing `onAddPendingThirdDay`. The 3rd-day updates
  // staged here are filed against the leave once it's saved.
  const pendingMode = !config.thirdDayParentMovementId && !!config.onAddPendingThirdDay
  // Count shown in Criterion 3: live DB count when there's a parent, else the
  // length of the locally-staged pending list.
  const thirdDayDisplayCount = config.thirdDayParentMovementId
    ? config.thirdDayCount
    : (config.pendingThirdDay?.length ?? 0)

  // Violation banner (RBTD only).
  const violationCount = countRbtdViolations({
    textedSupv: s.textedSupv,
    calledSupv: s.calledSupv,
    thirdDayActualCount: config.thirdDayCount ?? 0,
    leaveDurationDays: config.leaveDurationDays,
    leaveType: config.leaveType ?? null,
    proofPresented: s.proofPresented,
  })
  const prevViolationCount = useRef(violationCount)
  const [flash, setFlash] = useState(false)
  useEffect(() => {
    if (prevViolationCount.current !== violationCount) {
      setFlash(true)
      const t = setTimeout(() => setFlash(false), 250)
      prevViolationCount.current = violationCount
      return () => clearTimeout(t)
    }
  }, [violationCount])

  return (
    <div className="space-y-3">
      {config.note && (
        <div className="rounded border border-blue-200 bg-blue-50 px-3 py-2 text-xs text-blue-800">
          {config.note}
        </div>
      )}

      {/* Criterion 1 — Texted Supervisor */}
      <div className="space-y-2">
        <p className="text-xs font-semibold uppercase tracking-wider text-gray-500 flex items-center">
          Criterion 1 — Texted Supervisor
          <HelpHint id="texted" />
        </p>
        <div className="flex items-center gap-2 text-sm">
          <Switch id="scr-texted-supv" className={TAP_SLOP_FIXED_MD} checked={s.textedSupv} onCheckedChange={s.setTextedSupv} />
          <label htmlFor="scr-texted-supv" className={cn(TAP_MD, 'inline-flex items-center')}>Yes, supervisor was texted</label>
        </div>
        {s.textedSupv && (
          <div className="ml-6 space-y-2 border-l-2 border-emerald-200 pl-3">
            <div>
              <label className="text-xs font-medium text-gray-600">Time</label>
              <input
                type="datetime-local"
                value={s.textedAt}
                onChange={(e) => s.setTextedAt(e.target.value)}
                className={cn('mt-1 w-full', inputCls(), TAP_MD)}
              />
            </div>
            <div>
              <label className="text-xs font-medium text-gray-600">Person who received it</label>
              <input
                type="text"
                value={s.textedPerson}
                onChange={(e) => s.setTextedPerson(e.target.value)}
                placeholder="e.g. SO Segu, Ceka"
                className={cn('mt-1 w-full', inputCls(), TAP_MD)}
              />
            </div>
            <div>
              <label className="text-xs font-medium text-gray-600">Optional attachment (screenshot)</label>
              <ExistingAttachmentLink href={config.existingTextedAttachmentHref ?? null} fromLeave={config.existingFromLeave} />
              {/* capture={undefined} → file picker, not camera (admin desktop form;
                  EagerUploader defaults capture to 'environment' for phone guards) */}
              <EagerUploader
                name="scr_texted_attachment_url"
                bucket="movement-documents"
                folder={config.attachmentFolders.texted}
                userId={config.userId}
                accept=".pdf,.jpg,.jpeg,.png,image/*"
                capture={undefined}
                onStateChange={(st) => s.setTextedAttachment({ url: st.urls[0] ?? null, pending: st.pending, hasError: st.hasError })}
              />
            </div>
          </div>
        )}
      </div>

      {/* Criterion 2 — Called Supervisor */}
      <div className="space-y-2 pt-3 border-t border-gray-100">
        <p className="text-xs font-semibold uppercase tracking-wider text-gray-500 flex items-center">
          Criterion 2 — Called Supervisor
          <HelpHint id="called" />
        </p>
        <div className="flex items-center gap-2 text-sm">
          <Switch id="scr-called-supv" className={TAP_SLOP_FIXED_MD} checked={s.calledSupv} onCheckedChange={s.setCalledSupv} />
          <label htmlFor="scr-called-supv" className={cn(TAP_MD, 'inline-flex items-center')}>Yes, supervisor was called</label>
        </div>
        {s.calledSupv && (
          <div className="ml-6 space-y-2 border-l-2 border-emerald-200 pl-3">
            <div>
              <label className="text-xs font-medium text-gray-600">Time</label>
              <input
                type="datetime-local"
                value={s.calledAt}
                onChange={(e) => s.setCalledAt(e.target.value)}
                className={cn('mt-1 w-full', inputCls(), TAP_MD)}
              />
            </div>
            <div>
              <label className="text-xs font-medium text-gray-600">Person who received it</label>
              <input
                type="text"
                value={s.calledPerson}
                onChange={(e) => s.setCalledPerson(e.target.value)}
                placeholder="e.g. SG Fovora, Cepu"
                className={cn('mt-1 w-full', inputCls(), TAP_MD)}
              />
            </div>
            <div>
              <label className="text-xs font-medium text-gray-600">Optional attachment (screenshot of call log)</label>
              <ExistingAttachmentLink href={config.existingCalledAttachmentHref ?? null} fromLeave={config.existingFromLeave} />
              <EagerUploader
                name="scr_called_attachment_url"
                bucket="movement-documents"
                folder={config.attachmentFolders.called}
                userId={config.userId}
                accept=".pdf,.jpg,.jpeg,.png,image/*"
                capture={undefined}
                onStateChange={(st) => s.setCalledAttachment({ url: st.urls[0] ?? null, pending: st.pending, hasError: st.hasError })}
              />
            </div>
          </div>
        )}
      </div>

      {/* Criterion 3 — No. of 3rd-Day Leave Updates (SL/EL only) */}
      {config.showThirdDay && (
        <div className="space-y-2 pt-3 border-t border-gray-100">
          <p className="text-xs font-semibold uppercase tracking-wider text-gray-500">
            Criterion 3 — No. of 3rd-Day Leave Updates
          </p>
          <div className="flex flex-wrap items-center gap-3">
            <input
              type="text"
              value={thirdDayDisplayCount ?? '…'}
              readOnly
              className={cn(
                'w-24',
                inputCls(),
                TAP_MD,
                config.flagMissingThirdDay
                  ? 'bg-red-50 text-red-900 font-semibold'
                  : 'bg-gray-50 text-gray-700',
              )}
            />
            <button
              type="button"
              disabled={(!config.thirdDayParentMovementId && !pendingMode) || !config.leaveType}
              className={cn(TAP_MD, 'rounded bg-blue-600 px-3 py-1.5 text-sm font-semibold text-white hover:bg-blue-700 disabled:cursor-not-allowed disabled:opacity-40')}
              onClick={() => setThirdDayModalOpen(true)}
              title={!config.thirdDayParentMovementId && !pendingMode ? 'Available after the leave is saved' : undefined}
            >
              + Add / view 3rd-day updates{thirdDayDisplayCount != null ? ` (${thirdDayDisplayCount})` : ''}
            </button>
          </div>
          {config.flagMissingThirdDay && (
            <p className="text-xs text-red-600">⚠ Required for SL/EL</p>
          )}
          {pendingMode && (
            <p className="text-xs text-gray-500">
              Add 3rd-day updates now — they&apos;ll be saved against this leave the moment you submit it.
            </p>
          )}
          {!config.thirdDayParentMovementId && !pendingMode && (
            <p className="text-xs text-gray-500">
              3rd-day updates can be added once this leave is saved (they attach to the leave record).
            </p>
          )}
          <ThirdDayUpdateModal
            open={thirdDayModalOpen}
            onOpenChange={setThirdDayModalOpen}
            parentMovementId={config.thirdDayParentMovementId}
            guardId={config.guardId}
            leaveType={config.leaveType}
            canAdd={(!!config.thirdDayParentMovementId || pendingMode) && !!config.leaveType}
            pendingMode={pendingMode}
            pendingUpdates={config.pendingThirdDay ?? []}
            onAddPending={config.onAddPendingThirdDay}
            onDeletePending={config.onDeletePendingThirdDay}
            userId={config.userId}
          />
        </div>
      )}

      {/* Criterion (3 or 4) — Proof Presented */}
      <div className="space-y-2 pt-3 border-t border-gray-100">
        <p className="text-xs font-semibold uppercase tracking-wider text-gray-500 flex items-center">
          Criterion {proofNumber} — Proof Presented
          <HelpHint id="proof" />
        </p>
        <div className="flex items-center gap-2 text-sm">
          <Switch id="scr-proof-presented" className={TAP_SLOP_FIXED_MD} checked={s.proofPresented} onCheckedChange={s.setProofPresented} />
          <label htmlFor="scr-proof-presented" className={cn(TAP_MD, 'inline-flex items-center')}>Yes, proof was presented</label>
        </div>
        {s.proofPresented && (
          <div className="ml-6 space-y-2 border-l-2 border-emerald-200 pl-3">
            <div>
              <label className="text-xs font-medium text-gray-600">Attachment (medical cert / NOA / proof document)</label>
              <ExistingAttachmentLink href={config.existingProofAttachmentHref ?? null} fromLeave={config.existingFromLeave} />
              <EagerUploader
                name="scr_proof_attachment_url"
                bucket="movement-documents"
                folder={config.attachmentFolders.proof}
                userId={config.userId}
                accept=".pdf,.jpg,.jpeg,.png,image/*"
                capture={undefined}
                onStateChange={(st) => s.setProofAttachment({ url: st.urls[0] ?? null, pending: st.pending, hasError: st.hasError })}
              />
            </div>
          </div>
        )}
      </div>

      {config.showViolationBanner && (
        <div className={`mt-4 rounded border border-amber-200 px-3 py-2 transition-colors duration-200 ${flash ? 'bg-amber-100' : 'bg-amber-50'}`}>
          <p className="text-xs font-semibold uppercase tracking-wider text-amber-700">
            {violationCount} of 4 violations
          </p>
          <p className="mt-1 text-xs text-amber-800">
            {(() => {
              const required = requiredThirdDayUpdates(config.leaveDurationDays)
              const thirdDayShort =
                (config.leaveType === 'sick' || config.leaveType === 'emergency') &&
                required > 0 &&
                (config.thirdDayCount ?? 0) < required
              return [
                !s.textedSupv && 'Missing text to supervisor',
                !s.calledSupv && 'Missing call to supervisor',
                thirdDayShort && `Missing 3rd-day updates (${config.thirdDayCount ?? 0} of ${required} required)`,
                !s.proofPresented && 'No proof presented',
              ].filter(Boolean).join(' · ') || 'All criteria met'
            })()}
          </p>
        </div>
      )}
    </div>
  )
}
