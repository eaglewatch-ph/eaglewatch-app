'use client'

import React, { useMemo, useState, useTransition } from 'react'
import { escapeCsvCell } from '@/lib/csv'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { toast } from 'sonner'
import ConfirmActionDialog from '@/components/ConfirmActionDialog'
import { isNextRedirect } from '@/lib/offline/queue-handlers'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { noteServerReached, useSafeRefresh } from '@/lib/ui/safe-refresh'
import { maybeDoneText, actionFailureText } from '@/lib/ui/failure-text'
import { isSignedOutRejection } from '@/lib/auth/signed-out'
import ReportStatusBadge from '@/components/reports/ReportStatusBadge'
import SaFilterSelect from '@/components/reports/SaFilterSelect'
import { useRowSelection } from '@/components/admin/bulk/useRowSelection'
import BulkBar, { type BulkBarAction } from '@/components/admin/bulk/BulkBar'
import { InspectionLiveLinkChip } from '@/app/dashboard/reports/securityassistant/inspection/InspectionLiveLinkChip'
import { TAP_MD, TAP_ICON_MD, TAP_SELECT_MD } from '@/lib/ui/tap-target'
import { todayPHT } from '@/lib/datetime/pht'
import { matchesPhtDateRange } from '@/lib/soundoff/ps-det-inspections'
import { formatPhtDateTime } from '@/lib/datetime/pht-datetime'
import { PhtDateTime } from '@/components/datetime/PhtDateTime'
import { PhtDate } from '@/components/datetime/PhtDate'
import { PhtTime } from '@/components/datetime/PhtTime'
import { inspectionInstant } from '@/lib/inspections/inspection-instant'
import { detVisitSpan } from '@/lib/sa-inspections/det-visit'

export type DetRow = {
  id: string
  submitted_at: string
  /** Generated: the visit start (visit_date + time_in, PHT) for a dated row, submitted_at for an undated one. The list's sort, date filter and 30-day count read it. */
  inspected_at?: string | null
  visit_date?: string | null
  end_date?: string | null
  time_in?: string | null
  time_out?: string | null
  submitted_by: string
  total_violations: number | null
  review_status: 'pending' | 'reviewed' | 'email_sent' | 'approved' | 'rejected'
  reviewer_notes: string | null
  detachment_id: string | null
  sa_id: string
  detachments: { name: string } | null
  security_assistants: { full_name: string } | null
}

/** Result shape returned by the per-variant soft-delete server action. */
type SoftDeleteResult = { ok: boolean; error?: string; count?: number; skipped?: number }

interface Props {
  records: DetRow[]
  isElevated: boolean
  detachmentOptions: { id: string; name: string }[]
  isAdmin?: boolean
  currentUserId?: string
  /** Set of inspection ids with a live public share link — shows the chip next to View. */
  liveShareIds?: Set<string>
  /**
   * Per-variant wiring — the only things that differ between the McDonald's
   * (`sa_inspections_det`) and Planet Sports (`sa_inspections_planet_sports_det`)
   * inspection lists. Everything else is shared.
   */
  /** Server action that soft-deletes the given inspection ids for this variant. */
  softDelete: (ids: string[]) => Promise<SoftDeleteResult>
  /** reports-trash tab key, e.g. `inspection_det` / `inspection_ps_det`. */
  trashTab: string
  /** audit-log resource prefix, e.g. `sa_inspection_det` / `sa_inspection_ps_det`. */
  auditResource: string
  /** Detail-route base (no trailing slash), e.g. `/dashboard/reports/securityassistant/inspection/det`. */
  viewHrefBase: string
  // Server-computed (Date.now()) — never derive from the device clock here,
  // or the server HTML and the device clock can disagree and fail hydration.
  nowMs: number
}

const hhmm = (t: string | null | undefined) => (t ?? '').slice(0, 5)

/** The visit's span for a dated row (null for an undated one: it has no visit date to show). */
function datedSpan(r: DetRow) {
  return r.visit_date && r.end_date ? detVisitSpan({ visit_date: r.visit_date, end_date: r.end_date, time_in: r.time_in ?? null, time_out: r.time_out ?? null }) : null
}

// Visit columns are blank for an undated row; "Filed" is always the filing time (an undated row's only date).
function exportCsv(rows: DetRow[]) {
  const header = ['Visit Date', 'Time In', 'Time Out', 'Filed', 'SA', 'Detachment', 'Violations', 'Status', 'Reviewer Notes']
  const csv = [header, ...rows.map((r) => [
    r.visit_date ?? '',
    r.visit_date ? hhmm(r.time_in) : '',
    r.visit_date ? hhmm(r.time_out) : '',
    formatPhtDateTime(r.submitted_at, 'medium'),
    r.security_assistants?.full_name ?? '',
    r.detachments?.name ?? '',
    String(r.total_violations ?? 0),
    r.review_status,
    r.reviewer_notes ?? '',
  ])]
    .map((row) => row.map((c) => escapeCsvCell(c)).join(','))
    .join('\n')
  const blob = new Blob([csv], { type: 'text/csv' })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = `det-inspections-${todayPHT()}.csv`
  a.click()
  URL.revokeObjectURL(url)
}

export default function DetInspectionDashboard({
  records,
  isElevated,
  detachmentOptions,
  isAdmin = false,
  currentUserId,
  liveShareIds,
  softDelete,
  trashTab,
  auditResource,
  viewHrefBase,
  nowMs,
}: Props) {
  const [search, setSearch]     = useState('')
  const [detFilter, setDet]     = useState('')
  const [saFilter, setSa]       = useState('')
  const [statusFilter, setSt]   = useState('')
  const [notesFilter, setNotes] = useState('')   // '' | 'has' | 'none'
  const [fromDate, setFrom]     = useState('')
  const [toDate, setTo]         = useState('')

  const saOptions = useMemo(() => {
    const seen = new Map<string, string>()
    for (const r of records) {
      if (r.sa_id && r.security_assistants?.full_name) seen.set(r.sa_id, r.security_assistants.full_name)
    }
    return Array.from(seen, ([id, name]) => ({ id, name })).sort((a, b) => a.name.localeCompare(b.name))
  }, [records])

  const filtered = useMemo(() => {
    const q = search.toLowerCase()
    return records.filter((r) => {
      if (detFilter && r.detachment_id !== detFilter) return false
      if (saFilter && r.sa_id !== saFilter) return false
      if (statusFilter && r.review_status !== statusFilter) return false
      if (notesFilter === 'has' && !r.reviewer_notes) return false
      if (notesFilter === 'none' && r.reviewer_notes) return false
      if (!matchesPhtDateRange(inspectionInstant(r), fromDate, toDate)) return false
      if (q) {
        const hay = `${r.detachments?.name ?? ''} ${r.security_assistants?.full_name ?? ''}`.toLowerCase()
        if (!hay.includes(q)) return false
      }
      return true
    })
  }, [records, search, detFilter, saFilter, statusFilter, notesFilter, fromDate, toDate])

  const totalViolations = useMemo(() => filtered.reduce((s, r) => s + (r.total_violations ?? 0), 0), [filtered])
  const avgViolations = filtered.length > 0 ? (totalViolations / filtered.length).toFixed(1) : '0'
  const last30dCount = useMemo(() => {
    const cutoff = nowMs - 30 * 24 * 60 * 60 * 1000
    return filtered.filter((r) => new Date(inspectionInstant(r)).getTime() >= cutoff).length
  }, [filtered, nowMs])
  const pending = filtered.filter((r) => r.review_status === 'pending').length

  const router = useRouter()
  const safeRefresh = useSafeRefresh()
  const [isBulk, startBulk] = useTransition()
  // Bulk-delete dialog: ids are captured at click time (the count in the title is the array
  // sent to the action) and kept in their own state, with `open` driven separately so the
  // copy does not blank during the close animation.
  const [bulkIds, setBulkIds] = useState<string[]>([])
  const [bulkOpen, setBulkOpen] = useState(false)
  const isDeletable = (r: DetRow) => isAdmin || r.submitted_by === currentUserId
  const deletableIds = useMemo(() => filtered.filter(isDeletable).map((r) => r.id), [filtered, isAdmin, currentUserId])
  const hasAnyDeletable = deletableIds.length > 0
  const sel = useRowSelection(deletableIds)

  function handleBulkDelete() {
    const ids = Array.from(sel.selected)
    if (ids.length === 0) return
    setBulkIds(ids)
    setBulkOpen(true)
  }

  function runBulkDelete() {
    const ids = bulkIds
    startBulk(async () => {
      try {
        const res = await softDelete(ids)
        // The action returned (ok or a returned error): the server answered, so a stale connection-lost toast goes (h34).
        const owed = noteServerReached()
        if (!res.ok) {
          toast.error(res.error ?? 'Delete failed')
          if (owed) await safeRefresh({ startTransition: startBulk }) // a returned error revalidated nothing: run the owed recovery refresh
          return
        }
        sel.clear()
        const extra = res.skipped ? ` (${res.skipped} skipped — not yours)` : ''
        if (res.count === 0) {
          // Nothing was trashed (every row was someone else's, or already gone).
          toast.info(`Nothing moved to Trash${extra}`)
          // Awaited inside startBulk: the bulk lock (isBulk) holds until the refreshed rows land, so a second bulk action cannot act on the deleted rows.
          await safeRefresh({ startTransition: startBulk })
          return
        }
        toast.success(`${res.count} moved to Trash${extra}.`, {
          duration: 6000,
          action: { label: 'View Trash', onClick: () => router.push(`/dashboard/admin/reports-trash?tab=${trashTab}`) },
          cancel: { label: 'View audit log', onClick: () => router.push(`/dashboard/admin/audit-log?resource=${auditResource}:`) },
        })
        await safeRefresh({ startTransition: startBulk })
      } catch (e) {
        if (isNextRedirect(e)) return
        addBreadcrumbLazy('action.rejected', 'inspection-det-dashboard:bulk-delete')
        // The call rejected, so the delete may have landed: the table renders from props, so one refresh shows the truth.
        toast.error(actionFailureText(e, maybeDoneText('Delete', 'in Trash')))
        if (!isSignedOutRejection(e)) await safeRefresh({ startTransition: startBulk })
      } finally {
        setBulkOpen(false)
      }
    })
  }

  return (
    <div className="space-y-5">
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
        <StatCard label="Total inspections"   value={String(filtered.length)} color="bg-blue-50 border-blue-200 text-blue-900" />
        <StatCard label="Total violations"    value={String(totalViolations)} color="bg-red-50 border-red-200 text-red-900" />
        <StatCard label="Avg violations / insp." value={avgViolations}         color="bg-amber-50 border-amber-200 text-amber-900" />
        <StatCard label="Last 30 days"        value={String(last30dCount)}    color="bg-indigo-50 border-indigo-200 text-indigo-900" />
      </div>

      <div className="flex flex-wrap gap-2">
        <input
          type="text"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder="Search detachment or SA…"
          className={`${TAP_MD} flex-1 min-w-[200px] border border-gray-300 rounded-lg px-3 py-2 text-base md:text-sm focus:outline-none focus:ring-2 focus:ring-blue-500`}
        />
        <select value={detFilter} onChange={(e) => setDet(e.target.value)}
          className={`${TAP_SELECT_MD} border border-gray-300 rounded-lg px-3 py-2 text-base md:text-sm focus:outline-none focus:ring-2 focus:ring-blue-500`}>
          <option value="">All detachments</option>
          {detachmentOptions.map((d) => (<option key={d.id} value={d.id}>{d.name}</option>))}
        </select>
        {isElevated && saOptions.length > 1 && (
          <SaFilterSelect
            value={saFilter}
            onChange={setSa}
            options={saOptions}
            placeholder="All SA"
            emptyText="No matching SA."
            ariaLabel="Filter by Security Assistant"
          />
        )}
        <select value={statusFilter} onChange={(e) => setSt(e.target.value)}
          className={`${TAP_SELECT_MD} border border-gray-300 rounded-lg px-3 py-2 text-base md:text-sm focus:outline-none focus:ring-2 focus:ring-blue-500`}>
          <option value="">All statuses</option>
          <option value="pending">Pending</option>
          <option value="reviewed">Reviewed</option>
          <option value="approved">Approved</option>
          <option value="rejected">Rejected</option>
        </select>
        <select value={notesFilter} onChange={(e) => setNotes(e.target.value)}
          aria-label="Filter by reviewer notes"
          className={`${TAP_SELECT_MD} border border-gray-300 rounded-lg px-3 py-2 text-base md:text-sm focus:outline-none focus:ring-2 focus:ring-blue-500`}>
          <option value="">All notes</option>
          <option value="has">Has reviewer notes</option>
          <option value="none">No reviewer notes</option>
        </select>
        <input type="date" value={fromDate} onChange={(e) => setFrom(e.target.value)}
          className={`${TAP_MD} border border-gray-300 rounded-lg px-3 py-2 text-base md:text-sm focus:outline-none focus:ring-2 focus:ring-blue-500`} />
        <input type="date" value={toDate} onChange={(e) => setTo(e.target.value)}
          className={`${TAP_MD} border border-gray-300 rounded-lg px-3 py-2 text-base md:text-sm focus:outline-none focus:ring-2 focus:ring-blue-500`} />
        <button
          onClick={() => exportCsv(filtered)}
          disabled={filtered.length === 0}
          className={`${TAP_MD} text-sm border border-gray-300 rounded-lg px-3 py-2 bg-white hover:bg-gray-50 text-gray-700 disabled:opacity-50`}>
          Export CSV
        </button>
      </div>

      {pending > 0 && (
        <div className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900">
          <strong>{pending}</strong> inspection{pending === 1 ? '' : 's'} pending review.
        </div>
      )}

      <div className="bg-white rounded-xl border border-gray-200 overflow-x-auto">
        <table className="w-full min-w-[560px] text-sm">
          <thead className="bg-gray-50 border-b border-gray-200">
            <tr>
              <th className="px-3 py-3 w-8">
                {hasAnyDeletable && (
                  <label className={`${TAP_ICON_MD} inline-flex items-center justify-center`}>
                    {/* tap-ok: native checkbox — the wrapping <label> above carries TAP_ICON_MD and forwards the tap */}
                    <input
                      type="checkbox"
                      aria-label="Select all on this page"
                      aria-checked={sel.allOnPageSelected ? 'true' : sel.someOnPageSelected ? 'mixed' : 'false'}
                      ref={(el) => { if (el) el.indeterminate = sel.someOnPageSelected }}
                      checked={sel.allOnPageSelected}
                      onChange={(e) => sel.togglePage(deletableIds, e.target.checked)}
                      className="h-4 w-4 rounded border-gray-300 text-blue-600 focus:ring-blue-500 align-middle"
                    />
                  </label>
                )}
              </th>
              <th className="text-left px-4 py-3 font-medium text-gray-600">Date / Time</th>
              {isElevated && <th className="text-left px-4 py-3 font-medium text-gray-600">SA</th>}
              <th className="text-left px-4 py-3 font-medium text-gray-600">Detachment</th>
              <th className="text-right px-4 py-3 font-medium text-gray-600">Violations</th>
              <th className="text-left px-4 py-3 font-medium text-gray-600">Status</th>
              <th className="text-right px-4 py-3 font-medium text-gray-600">View</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-gray-100">
            {filtered.map((r) => (
              <tr key={r.id} className={`hover:bg-gray-50 ${sel.isSelected(r.id) ? 'bg-blue-50/40' : ''}`}>
                {isDeletable(r) ? (
                  <td className="px-3 py-3" onClick={(e) => e.stopPropagation()}>
                    <label className={`${TAP_ICON_MD} inline-flex items-center justify-center`}>
                      {/* tap-ok: native checkbox — the wrapping <label> above carries TAP_ICON_MD and forwards the tap; the parent <td> already stops propagation */}
                      <input
                        type="checkbox"
                        aria-label="Select inspection"
                        checked={sel.isSelected(r.id)}
                        onClick={(e) => { e.stopPropagation(); sel.toggle(r.id, { shift: (e as React.MouseEvent).shiftKey }) }}
                        onChange={() => { /* handled in onClick to capture shiftKey */ }}
                        className="h-4 w-4 rounded border-gray-300 text-blue-600 focus:ring-blue-500 align-middle"
                      />
                    </label>
                  </td>
                ) : (
                  <td className="px-3 py-3" />
                )}
                <td className="px-4 py-3 text-gray-900 whitespace-nowrap"><WhenCell r={r} /></td>
                {isElevated && <td className="px-4 py-3 text-gray-600">{r.security_assistants?.full_name ?? '—'}</td>}
                <td className="px-4 py-3 text-gray-600">{r.detachments?.name ?? '—'}</td>
                <td className="px-4 py-3 text-right font-mono text-gray-700">{r.total_violations ?? 0}</td>
                <td className="px-4 py-3">
                  <div className="inline-flex items-center gap-1.5">
                    <ReportStatusBadge value={r.review_status} />
                    {r.reviewer_notes && <NoteIcon note={r.reviewer_notes} />}
                  </div>
                </td>
                <td className="px-4 py-3 text-right">
                  <div className="inline-flex items-center gap-1.5 justify-end">
                    {liveShareIds?.has(r.id) && <InspectionLiveLinkChip />}
                    <Link href={`${viewHrefBase}/${r.id}`}
                      className={`${TAP_MD} block text-xs text-blue-600 hover:underline font-medium`}>View</Link>
                  </div>
                </td>
              </tr>
            ))}
            {filtered.length === 0 && (
              <tr><td colSpan={isElevated ? 7 : 6} className="px-4 py-10 text-center text-gray-400">
                No inspections match the current filters.
              </td></tr>
            )}
          </tbody>
        </table>
      </div>

      {hasAnyDeletable && sel.count > 0 && (
        <BulkBar
          count={sel.count}
          onClear={sel.clear}
          actions={[{ key: 'delete', label: 'Delete', tone: 'danger', onClick: handleBulkDelete, disabled: isBulk }] as BulkBarAction[]}
        />
      )}

      <ConfirmActionDialog
        open={bulkOpen}
        onOpenChange={setBulkOpen}
        title={`Delete ${bulkIds.length} inspection${bulkIds.length > 1 ? 's' : ''}?`}
        description="They move to Trash — a super-admin can restore them."
        confirmLabel="Delete"
        pendingLabel="Deleting…"
        pending={isBulk}
        onConfirm={runBulkDelete}
      />
    </div>
  )
}

/** Date / Time cell: the VISIT date and time in-out for a dated row; the filing time with a muted note for an undated one. */
function WhenCell({ r }: { r: DetRow }) {
  const span = datedSpan(r)
  if (r.visit_date && r.end_date && span) {
    return (
      <span data-testid="visit-when">
        <PhtDate ymd={r.visit_date} /> · <PhtTime value={span.startIso} /> - {span.overnight && <><PhtDate ymd={r.end_date} /> · </>}<PhtTime value={span.endIso} />
      </span>
    )
  }
  return (
    <span data-testid="filed-when">
      <PhtDateTime value={r.submitted_at} preset="medium" />
      <span className="block text-xs text-gray-400">Filed, no visit date</span>
    </span>
  )
}

function NoteIcon({ note }: { note: string }) {
  return (
    <span
      title={`Reviewer note: ${note}`}
      aria-label={`Reviewer note: ${note}`}
      className="inline-flex items-center text-amber-600 cursor-help"
    >
      <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.8}>
        <path strokeLinecap="round" strokeLinejoin="round"
          d="M8 10h8M8 14h5m-9 6.5L7 18h11a2 2 0 002-2V7a2 2 0 00-2-2H6a2 2 0 00-2 2v13.5z" />
      </svg>
    </span>
  )
}

function StatCard({ label, value, color }: { label: string; value: string; color: string }) {
  return (
    <div className={`rounded-xl border px-4 py-3 ${color}`}>
      <p className="text-2xl font-bold tabular-nums">{value}</p>
      <p className="text-xs font-medium mt-0.5 opacity-75">{label}</p>
    </div>
  )
}
