'use client'

// app/dashboard/admin/clients/idof/(hub)/augmentation/AugmentationExpandedPanel.tsx
//
// Inline-expansion panel for an Augmentation Report row (PR5b Task 5b-11).
// Renders full report detail not already visible in the row above, photo
// evidence via PhotoLightbox, explicit Approve/Reject controls for pending
// rows (mirrors GuardRequestExpandedPanel's RequestStatusActions block —
// duplicates the taxonomy dropdown's transitions for clarity), a Closeout
// mount point for awaiting_closeout rows (built out in Task 5b-13), and a
// simple reviewed/completed audit summary.

import { photoHref } from '@/lib/storage/media-href'
import { useState } from 'react'
import Link from 'next/link'
import { toast } from 'sonner'
import PhotoLightbox from '@/components/PhotoLightbox'
import { fmtDate, fmtDateRangeParts } from '@/lib/movements/format'
import type { AugmentationQueueRow } from './augmentation-queue-config'
import { approveAugmentation, rejectAugmentation } from './augmentation-actions'
import CloseoutPanel from './CloseoutPanel'
import TenantJrfEditControl from './TenantJrfEditControl'
import { TAP_MD } from '@/lib/ui/tap-target'
import { cn } from '@/lib/utils'
import { PhtDateTime } from '@/components/datetime/PhtDateTime'
import { useSafeRefresh } from '@/lib/ui/safe-refresh'

function AugmentationStatusActions({ row }: { row: AugmentationQueueRow }) {
  const safeRefresh = useSafeRefresh()
  const [busy, setBusy] = useState(false)
  const [showReject, setShowReject] = useState(false)
  const [reason, setReason] = useState('')

  if (row.state !== 'pending') return null

  async function handleApprove() {
    setBusy(true)
    const r = await approveAugmentation(row.id)
    if ('error' in r) {
      setBusy(false)
      toast.error(r.error, { duration: 5000 })
      return
    }
    toast.success('Report approved.')
    await safeRefresh() // the buttons stay locked until the refreshed row lands (approve revalidates nothing)
    setBusy(false)
  }

  async function handleReject() {
    const trimmed = reason.trim()
    if (!trimmed) {
      toast.error('A reason is required to reject.')
      return
    }
    setBusy(true)
    const r = await rejectAugmentation(row.id, trimmed)
    if ('error' in r) {
      setBusy(false)
      toast.error(r.error, { duration: 5000 })
      return
    }
    toast.success('Report rejected.')
    setShowReject(false)
    setReason('')
    await safeRefresh() // as in handleApprove
    setBusy(false)
  }

  return (
    <div className="border-t border-gray-200 pt-3 space-y-2">
      <p className="text-[11px] font-semibold uppercase tracking-wider text-gray-500">Change status</p>
      <div className="flex flex-wrap gap-2">
        <button
          type="button"
          disabled={busy}
          onClick={handleApprove}
          className={cn(TAP_MD, 'text-sm px-3 py-1.5 rounded-md font-medium disabled:opacity-50 bg-emerald-600 hover:bg-emerald-700 text-white')}
        >
          Approve
        </button>
        <button
          type="button"
          disabled={busy}
          onClick={() => setShowReject((v) => !v)}
          className={cn(TAP_MD, 'text-sm px-3 py-1.5 rounded-md font-medium disabled:opacity-50 bg-red-500 hover:bg-red-600 text-white')}
        >
          Reject
        </button>
      </div>
      {showReject && (
        <div className="space-y-2 pt-1">
          <textarea
            value={reason}
            onChange={(e) => setReason(e.currentTarget.value)}
            placeholder="Reason for rejecting…"
            rows={2}
            className={cn(TAP_MD, 'w-full text-base md:text-sm rounded-md border border-gray-300 px-2 py-1.5')}
          />
          <button
            type="button"
            disabled={busy || !reason.trim()}
            onClick={handleReject}
            className={cn(TAP_MD, 'text-sm px-3 py-1.5 rounded-md font-medium disabled:opacity-50 bg-red-600 hover:bg-red-700 text-white')}
          >
            Confirm reject
          </button>
        </div>
      )}
    </div>
  )
}

// PR5c Task 5c-7: when the augmenting guard is based at a different
// detachment than the augmentation site, offer a one-click deep-link into
// the Guard Movement quick-file flow, prefilled to file the matching
// on_duty_borrowed movement (home detachment / borrowed-to site / date
// range) — so the guard's borrowing is properly tracked. Never inserts a
// movement directly; the link only opens the existing quick-file modal,
// which still submits through submitMovement.
function BorrowedMovementOffer({ row }: { row: AugmentationQueueRow }) {
  const isApprovedLive = row.state === 'active' || row.state === 'awaiting_closeout'
  if (!isApprovedLive) return null
  if (!row.guard_id) return null
  if (!row.augmenting_guard_home_detachment_id) return null
  if (row.augmenting_guard_home_detachment_id === row.detachment_id) return null

  const href =
    `/dashboard/admin/deployment/guard-movement?new=${encodeURIComponent(row.guard_id)}`
    + `&type=on_duty_borrowed`
    + `&borrowedTo=${encodeURIComponent(row.detachment_id)}`
    + `&prefillFrom=${encodeURIComponent(row.report_date)}`
    + (row.end_date ? `&prefillTo=${encodeURIComponent(row.end_date)}` : '')

  return (
    <div className="rounded-md border border-blue-200 bg-blue-50 p-3 space-y-2">
      <p className="text-xs text-blue-900 leading-relaxed">
        Guard is based at another site — file the borrowed-duty movement to track it.
      </p>
      <Link
        href={href}
        className={cn(TAP_MD, 'inline-block text-sm px-3 py-1.5 rounded-md font-medium bg-blue-600 hover:bg-blue-700 text-white')}
      >
        Offer borrowed movement
      </Link>
    </div>
  )
}

export default function AugmentationExpandedPanel({ row }: { row: AugmentationQueueRow }) {
  const { dateRange, dayLabel } = fmtDateRangeParts(row.report_date, row.end_date)

  return (
    <div className="grid md:grid-cols-3 gap-4 p-4 bg-gray-50 border-t border-gray-200">
      {/* ── Left + center: metadata (spans 2 of 3 cols on desktop) ────────── */}
      <dl className="md:col-span-2 text-sm space-y-3">
        <div className="grid grid-cols-2 gap-3">
          <div>
            <dt className="text-[11px] font-semibold uppercase tracking-wider text-gray-500">Site</dt>
            <dd className="mt-1 text-gray-900">{row.detachment_name}</dd>
          </div>
          <div>
            <dt className="text-[11px] font-semibold uppercase tracking-wider text-gray-500">Shift</dt>
            <dd className="mt-1 text-gray-900 capitalize">{row.shift}</dd>
          </div>
          <div>
            <dt className="text-[11px] font-semibold uppercase tracking-wider text-gray-500">Guard</dt>
            <dd className="mt-1 text-gray-900">
              {row.guard_name ?? `— (${row.guards_count} guard${row.guards_count === 1 ? '' : 's'})`}
            </dd>
          </div>
          <div>
            <dt className="text-[11px] font-semibold uppercase tracking-wider text-gray-500">Covered</dt>
            <dd className="mt-1 text-gray-900">
              {row.covered_name ?? (row.report_kind === 'augmentation' ? '(unmanned post)' : '—')}
            </dd>
          </div>
          <div>
            <dt className="text-[11px] font-semibold uppercase tracking-wider text-gray-500">Range</dt>
            <dd className="mt-1 text-gray-900">
              {dateRange}
              {dayLabel && <span className="text-xs text-gray-500 ml-1.5">({dayLabel})</span>}
            </dd>
          </div>
          <div>
            <dt className="text-[11px] font-semibold uppercase tracking-wider text-gray-500">Hrs / day</dt>
            <dd className="mt-1 text-gray-900">{row.hours != null ? `${row.hours}h` : '—'}</dd>
          </div>
          {/* Tenant / JRF (20260925100000) — both optional. A blank one is
              normal (not every detachment uses JRFs), so it renders as a
              muted "—" / "Not recorded", never an error/amber state
              (decision 1) — never a warning, badge, or count anywhere. */}
          <div>
            <dt className="text-[11px] font-semibold uppercase tracking-wider text-gray-500">Tenant</dt>
            <dd className={row.tenant_name ? 'mt-1 text-gray-900' : 'mt-1 text-gray-400 italic'}>
              {row.tenant_name ?? '—'}
            </dd>
          </div>
          <div>
            <dt className="text-[11px] font-semibold uppercase tracking-wider text-gray-500">JRF signed</dt>
            <dd className={row.jrf_signed_on ? 'mt-1 text-gray-900' : 'mt-1 text-gray-400 italic'}>
              {row.jrf_signed_on ? fmtDate(row.jrf_signed_on) : 'Not recorded'}
            </dd>
          </div>
        </div>

        {/* Reason (full text) */}
        <div>
          <dt className="text-[11px] font-semibold uppercase tracking-wider text-gray-500">Reason</dt>
          <dd className="mt-1">
            <p className="whitespace-pre-wrap break-words text-gray-900">{row.reason}</p>
          </dd>
        </div>

        {/* Reviewer notes */}
        {row.reviewer_notes && (
          <div>
            <dt className="text-[11px] font-semibold uppercase tracking-wider text-gray-500">Reviewer notes</dt>
            <dd className="mt-1">
              <p className="whitespace-pre-wrap break-words text-gray-900">{row.reviewer_notes}</p>
            </dd>
          </div>
        )}

        {/* Filed by / at */}
        <div>
          <dt className="text-[11px] font-semibold uppercase tracking-wider text-gray-500">Filed</dt>
          <dd className="mt-1">
            <div className="text-gray-900"><PhtDateTime value={row.created_at} preset="medium" /></div>
            <div className="text-xs text-gray-600 mt-0.5">{row.filer_name}</div>
          </dd>
        </div>

        {/* Photos */}
        {row.photo_urls.length > 0 && (
          <div>
            <dt className="text-[11px] font-semibold uppercase tracking-wider text-gray-500 mb-1.5">Photos</dt>
            <dd className="flex flex-wrap gap-2">
              {row.photo_urls.map((p) => photoHref(p)).filter((u): u is string => u !== null).map((url, i) => (
                <PhotoLightbox key={url + i} src={url} alt={`Report photo ${i + 1}`} className="w-20 h-20">
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img src={url} alt="" className="w-20 h-20 object-cover rounded border border-gray-200" loading="lazy" />
                </PhotoLightbox>
              ))}
            </dd>
          </div>
        )}

        {/* Simple audit summary — reviewed_at/completed_at. No shared
            AuditTrail widget exists for other expanded panels to reuse
            (only per-surface variants: OverrideAuditTrail for SA payroll,
            AdminEditPanel's inline history for guard movement). */}
        {(row.reviewed_at || row.completed_at) && (
          <div className="pt-1 text-xs text-gray-500 space-y-0.5">
            {row.reviewed_at && <div>Reviewed <PhtDateTime value={row.reviewed_at} preset="medium" /></div>}
            {row.completed_at && <div>Completed <PhtDateTime value={row.completed_at} preset="medium" /></div>}
          </div>
        )}
      </dl>

      {/* ── Right: status actions / closeout mount point ───────────────────── */}
      <div className="space-y-3 md:border-l md:border-gray-200 md:pl-4">
        <div className="text-[11px] font-semibold text-gray-500 uppercase tracking-wide">Actions</div>

        {row.state === 'awaiting_closeout' && (
          <div className="rounded-md border-2 border-amber-300 bg-amber-50 p-3 text-xs text-amber-900">
            <p className="font-medium mb-2">Closeout — verify DTR then complete</p>
            <CloseoutPanel reportId={row.id} reportDate={row.report_date} endDate={row.end_date} detachmentId={row.detachment_id} />
          </div>
        )}

        {row.state === 'active' && (
          <p className="text-xs text-gray-500 leading-relaxed">
            This report is in its active window. Use the status pill in the row to unapprove it if it was approved
            in error. Closeout becomes available once the date range ends.
          </p>
        )}

        {row.state === 'completed' && (
          <div className="space-y-2">
            <p className="text-xs text-gray-500 leading-relaxed">This report has been closed out. No further action needed.</p>
            <a
              href={`/dashboard/admin/clients/idof/augmentation/${row.id}/export-pdf`}
              target="_blank"
              rel="noopener noreferrer"
              className={cn(TAP_MD, 'inline-block text-sm px-3 py-1.5 rounded-md font-medium bg-gray-700 hover:bg-gray-800 text-white')}
            >
              Download evidence PDF
            </a>
          </div>
        )}

        {row.state === 'rejected' && (
          <p className="text-xs text-gray-500 leading-relaxed">This report was rejected or unapproved. Terminal state.</p>
        )}

        <BorrowedMovementOffer row={row} />

        {/* Available at ANY status (decision 2, 20260925100000) — the JRF
            paperwork routinely arrives after the guard is already deployed,
            so this is never gated by row.state like the controls above. */}
        <div className="border-t border-gray-200 pt-3">
          <TenantJrfEditControl
            reportId={row.id}
            currentTenantName={row.tenant_name}
            currentJrfSignedOn={row.jrf_signed_on}
          />
        </div>

        <AugmentationStatusActions row={row} />
      </div>
    </div>
  )
}
