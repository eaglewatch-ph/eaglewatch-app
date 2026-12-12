'use client'

import { useState, useEffect } from 'react'
import { Button } from '@/components/ui/button'
import { Switch } from '@/components/ui/switch'
import EagerUploader from '@/components/reports/EagerUploader'
import type { ActiveLeave } from './types'
import type { SlotState } from '../shared/ScreeningCriteria'
import IasFormSheet from './IasFormSheet'
import { renderIasPdf } from '../../actions-ias-pdf'
import { getIasRecord } from '../../actions-ias'
import type { IasRecord } from '@/lib/ias/types'
import InlineFieldError from '@/components/forms/InlineFieldError'
import { TAP_MD, TAP_SLOP_FIXED_MD } from '@/lib/ui/tap-target'
import { whenStreamSettled } from '@/lib/ui/stream-settled'
import { cn } from '@/lib/utils'
import { PhtDateTime } from '@/components/datetime/PhtDateTime'

// Tab 3 of the Request Back to Duty form. Renders only when violationCount > 0
// or the guard has a prior AWOL. Subsequent Phase 4 tasks fill the body.
export default function DisciplineEndorsementTab({
  guardId,
  activeLeave,
  iasRecordId,
  setIasRecordId,
  userId,
  onGuardExplanationState,
  existingGuardExplanationHref,
  eligibleHazardPay,
  setEligibleHazardPay,
  onAtdAttachmentState,
  existingAtdAttachmentHref,
  returnToOfficeAt,
  setReturnToOfficeAt,
  violationCount,
  priorAwol,
  canEditSectionC,
}: {
  guardId: string
  activeLeave: ActiveLeave
  iasRecordId: string | null
  setIasRecordId: (v: string | null) => void
  userId: string
  onGuardExplanationState: (s: SlotState) => void
  existingGuardExplanationHref: string | null
  eligibleHazardPay: boolean
  setEligibleHazardPay: (v: boolean) => void
  onAtdAttachmentState: (s: SlotState) => void
  existingAtdAttachmentHref: string | null
  returnToOfficeAt: string
  setReturnToOfficeAt: (v: string) => void
  violationCount: number
  priorAwol: boolean
  /** Whether the current user has discipline-staff authority to fill Section C.
   *  Derived from getAdminAccess() on the server; passed through to IasFormSheet. */
  canEditSectionC: boolean
}) {
  const [iasOpen, setIasOpen] = useState(false)
  const [iasSummary, setIasSummary] = useState<IasRecord | null>(null)
  const [downloadError, setDownloadError] = useState<string | null>(null)

  useEffect(() => {
    if (!iasRecordId) {
      setIasSummary(null)
      return
    }
    let cancelled = false
    // // Not before the page has finished streaming in (lib/ui/stream-settled.ts).
    whenStreamSettled().then(() => (cancelled ? undefined : getIasRecord(iasRecordId))).then((r) => {
      if (!cancelled && r !== undefined) setIasSummary(r)
    })
    return () => {
      cancelled = true
    }
  }, [iasRecordId])

  async function handleDownload() {
    if (!iasRecordId) return
    setDownloadError(null)
    const res = await renderIasPdf(iasRecordId)
    if (!res.ok) {
      setDownloadError(res.error)
      return
    }
    const link = document.createElement('a')
    link.href = `data:application/pdf;base64,${res.base64}`
    link.download = res.filename
    link.click()
  }

  return (
    <div className="space-y-4">
      <div className="rounded border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800">
        <strong className="block">Why am I seeing this tab?</strong>
        {priorAwol
          ? "This guard's prior status was AWOL."
          : `This RBTD has ${violationCount} violation(s).`}
        {' '}The Discipline Endorsement tab is required.
      </div>

      <div className="space-y-2 pt-3 border-t border-gray-100">
        <p className="text-xs font-semibold uppercase tracking-wider text-gray-500">
          Investigation Action Slip (IAS)
        </p>
        <div className="flex gap-2">
          <Button className={TAP_MD} onClick={() => setIasOpen(true)}>
            {iasRecordId ? '📝 Edit IAS' : '📝 Open IAS form'}
          </Button>
          {iasRecordId && (
            <Button className={TAP_MD} variant="outline" onClick={handleDownload}>
              ⬇ Download PDF
            </Button>
          )}
        </div>
        <InlineFieldError
          message={downloadError}
          onRetry={() => { setDownloadError(null); handleDownload() }}
        />
        {iasRecordId && iasSummary && (
          <div className="rounded-md border border-gray-200 bg-gray-50 px-3 py-2 text-xs">
            <div className="flex items-center justify-between mb-1">
              <span className="font-semibold text-gray-700">
                {iasSummary.blotter_case_no ?? `IAS ${iasRecordId.slice(0, 8)}…`}
              </span>
              {iasSummary.commander_signed_at && (
                <span className="rounded bg-emerald-100 px-1.5 py-0.5 text-[10px] font-medium text-emerald-700">
                  Signed
                </span>
              )}
            </div>
            <div className="text-gray-600 space-y-0.5">
              {iasSummary.offense && (
                <div><strong>Offense:</strong> {iasSummary.offense}</div>
              )}
              {iasSummary.incident_what && (
                <div className="line-clamp-2"><strong>What:</strong> {iasSummary.incident_what}</div>
              )}
              {iasSummary.created_at && (
                <div className="text-gray-400 text-[10px]">
                  Filed <PhtDateTime value={new Date(iasSummary.created_at)} preset="numeric" />
                </div>
              )}
            </div>
          </div>
        )}
        {iasRecordId && !iasSummary && (
          <p className="text-xs text-gray-400 italic">Loading IAS summary…</p>
        )}
      </div>

      <IasFormSheet
        open={iasOpen}
        onOpenChange={setIasOpen}
        guardId={guardId}
        activeLeaveMovementId={activeLeave?.id ?? null}
        detachmentId={activeLeave?.detachment_id ?? null}
        existingIasId={iasRecordId}
        onSaved={setIasRecordId}
        canEditSectionC={canEditSectionC}
      />

      <div className="space-y-2 pt-3 border-t border-gray-100">
        <p className="text-xs font-semibold uppercase tracking-wider text-gray-500">
          Guard's Explanation
        </p>
        {existingGuardExplanationHref && (
          <div className="text-xs text-gray-600">
            Current:{' '}
            {/* tap-ok: inline prose link mid-sentence — growing it would break the line box */}
            <a
              href={existingGuardExplanationHref}
              target="_blank"
              rel="noopener noreferrer"
              className="text-blue-600 hover:underline"
            >
              view existing attachment
            </a>
            {' — uploading a new file below will replace it.'}
          </div>
        )}
        {/* capture={undefined} → file picker, not camera (admin desktop form) */}
        <EagerUploader
          name="rbtd_guard_explanation_url"
          bucket="movement-documents"
          folder="guard-movements/rbtd_guard_explanation"
          userId={userId}
          accept=".pdf,.jpg,.jpeg,.png,image/*"
          capture={undefined}
          onStateChange={(st) => onGuardExplanationState({ url: st.urls[0] ?? null, pending: st.pending, hasError: st.hasError })}
        />
        <p className="text-xs text-gray-500">
          Upload the guard's signed written explanation (one document).
        </p>
      </div>

      <div className="space-y-2 pt-3 border-t border-gray-100">
        <p className="text-xs font-semibold uppercase tracking-wider text-gray-500">
          Hazard Pay
        </p>
        <div className="flex items-center gap-2 text-sm">
          <Switch
            id="rbtd-hazard-pay"
            className={TAP_SLOP_FIXED_MD}
            checked={eligibleHazardPay}
            onCheckedChange={setEligibleHazardPay}
          />
          <label htmlFor="rbtd-hazard-pay" className={cn(TAP_MD, 'inline-flex items-center')}>Eligible for Hazard Pay</label>
        </div>
        {eligibleHazardPay && (
          <div className="ml-6 space-y-2 border-l-2 border-emerald-200 pl-3">
            <label className="text-xs font-medium text-gray-600">
              ATD form (Authority to Deduct)
            </label>
            {existingAtdAttachmentHref && (
              <div className="mb-2 text-xs text-gray-600">
                Current:{' '}
                {/* tap-ok: inline prose link mid-sentence — growing it would break the line box */}
                <a
                  href={existingAtdAttachmentHref}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="text-blue-600 hover:underline"
                >
                  view existing ATD
                </a>
                {' — uploading a new file below will replace it.'}
              </div>
            )}
            <EagerUploader
              name="rbtd_atd_attachment_url"
              bucket="movement-documents"
              folder="guard-movements/rbtd_atd_attachment"
              userId={userId}
              accept=".pdf,.jpg,.jpeg,.png,image/*"
              capture={undefined}
              onStateChange={(st) => onAtdAttachmentState({ url: st.urls[0] ?? null, pending: st.pending, hasError: st.hasError })}
            />
          </div>
        )}
      </div>

      <div className="pt-3 border-t border-gray-100">
        <label className="text-xs font-medium text-gray-600">
          Recommended Return to Office
        </label>
        <input
          type="datetime-local"
          value={returnToOfficeAt}
          onChange={(e) => setReturnToOfficeAt(e.target.value)}
          className={cn('mt-1 w-full rounded border border-gray-300 px-2 py-1 text-base md:text-sm', TAP_MD)}
        />
        <p className="text-xs text-gray-500 mt-1">
          Admin may override this on AO issuance.
        </p>
      </div>
    </div>
  )
}
