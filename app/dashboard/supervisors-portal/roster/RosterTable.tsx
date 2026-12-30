'use client'

import { useState, useTransition, useEffect, useMemo, useRef, useCallback } from 'react'
import {
  submit3rdDayUpdate, list3rdDayLogs, delete3rdDayLog,
} from './actions'
import type { ManpowerMatrixData } from './ManpowerMatrix'
import ManpowerSummaryStrip from './ManpowerSummaryStrip'
import type { GuardRow } from './types'
import {
  STATUS_TO_LEAVE_TYPE,
  ON_DUTY_SET, OUT_TEMP_SET, OUT_PERMANENT_SET, NEW_GUARD_SET, FOR_INTERVIEW_SET, FOR_OJT_SET,
} from './constants'
import { OnDutySection, OnLeaveSection, OutSection, arrivalNeedsSoundoff, type RosterViewMode } from './RosterSections'
import CollapsibleSection from './CollapsibleSection'
import RosterRealtime from './RosterRealtime'
import RequestBackToDutyForm from '@/app/dashboard/admin/deployment/guard-movement/forms/RequestBackToDutyForm'
import { BackToTop } from '@/components/ui/BackToTop'
import type { ModalGuard } from '@/lib/movements/modal-guard'
import type { PreloadedGuard } from '@/components/quick-file/types'
import { useQuickFile } from '@/components/quick-file/use-quick-file'
import { MovementAccessProvider } from './movement-access'
import { Plus, Download, Printer, Table2, LayoutGrid, TriangleAlert, ChevronDown } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { buildRosterCsv, rosterCsvFilename } from './roster-csv'
import { todayPHT } from '@/lib/datetime/pht'
import { Textarea } from '@/components/ui/textarea'
import { PhoneNumber } from '@/components/PhoneNumber'
import { useCardColumns } from '@/lib/use-card-columns'
import type { CardCols } from '@/lib/use-card-columns'
import CardColumnsControl from '@/components/admin/CardColumnsControl'
import GuardThumbnail from '@/components/admin/queue-page/GuardThumbnail'
import { TAP_ALWAYS } from '@/lib/ui/tap-target'
import ConfirmActionDialog from '@/components/ConfirmActionDialog'
import { isNextRedirect } from '@/lib/offline/queue-handlers'
import { addBreadcrumbLazy } from '@/lib/monitoring/sentry-lazy'
import { maybeDoneText, actionFailureText } from '@/lib/ui/failure-text'
import { useResetTimer } from '@/lib/hooks/use-reset-timer'

// Re-export shared types so long-standing callers (`roster/page.tsx`) keep working
// if they still import from this file.
export type { GuardRow }

type Props = {
  detachmentId: string
  detachmentName: string
  relieverRatio: string | null
  guards: GuardRow[]
  counts: { roster: number; onLeave: number; absent: number; authorizedToday: number; statusMismatch?: number }
  /** The On Duty header figures, computed by the page with staffCounts (D3/D4: SA only at the main office, overdue flip) —
   *  the same rule and inputs as the matrix, so the header and the Section II card agree. The list below is unaffected. */
  onDutyCounts: { onDuty: number; incoming: number }
  effectiveIsAdmin: boolean
  matrix: ManpowerMatrixData
  reportDate: string
  combinedMode?: boolean
  combinedDetNames?: string[] | null
  /**
   * Detachments in the current roster scope (id + name). Passed to the admin
   * "+ New Guard Movement" modal so its detachment picker can resolve the
   * default label for a picked guard's home detachment. Falls back to the
   * primary detachment when absent.
   */
  detachmentOptions?: { id: string; name: string }[]
  /**
   * Set only in single-detachment scope (page.tsx: `scopeIds.length === 1`) —
   * enables the header's "Print 201 Report" action. Null in combined/multi-
   * det view, where there is no single detachment's report to print. Not
   * threaded down into the sections: the underlying PDF route
   * (loadDetachmentDocRows) scopes by detachment_id only, not by section, so
   * one page-level button covers it — a per-section copy would just be the
   * same document repeated behind identical-looking buttons.
   */
  scopeDetachmentId?: string | null
  /** False for an admin who lacks Deployment edit: filing a movement here applies it at once (guard status flips), so
   *  submitGuardMovement's inner gate asks for Deployment edit. Hides every movement control (New Guard Movement, the
   *  status pill, File movement, Back to Duty). Computed by the server page; default true (supervisors, full admins). */
  canFileMovements?: boolean
  /** The signed-in viewer's id: the back-to-duty form's attachment uploads are filed under it and checked against it. */
  userId: string
}

// Roster view mode (table vs cards) — user-toggleable from the header, persisted
// in localStorage. Defaults to cards on phones (<768px), table elsewhere; an
// explicit choice wins over the width default. Mirrors useShowDetails' pattern.
const ROSTER_VIEW_MODE_KEY = 'eaglewatch.roster.viewMode.v1'
function useRosterViewMode(): [RosterViewMode, (m: RosterViewMode) => void] {
  const [mode, setMode] = useState<RosterViewMode>('table')
  useEffect(() => {
    try {
      const stored = window.localStorage.getItem(ROSTER_VIEW_MODE_KEY)
      if (stored === 'table' || stored === 'cards') { setMode(stored); return }
      if (window.matchMedia('(max-width: 767px)').matches) setMode('cards')
    } catch {
      // localStorage / matchMedia unavailable — table default is fine.
    }
  }, [])
  function update(m: RosterViewMode) {
    setMode(m)
    try { window.localStorage.setItem(ROSTER_VIEW_MODE_KEY, m) } catch {}
  }
  return [mode, update]
}

// Default movement type when filing for a guard in a given roster section. The
// unified modal still shows the full audience-appropriate type list; this is
// just the convenient starting selection (all are valid MOVEMENT_LABEL keys):
//  • on_duty  → most movements send the guard out → sick leave (avoids
//    auto-opening the heavy Assignment-Order form; deployers switch in one tap).
//  • on_leave → the dominant intent is bringing the out guard back.
//  • out      → permanently-out is a rare movement target → neutral default.
const SECTION_MOVEMENT_PREFILL: Record<'on_duty' | 'on_leave' | 'out', string> = {
  on_duty: 'on_sick_leave',
  on_leave: 'request_back_to_duty',
  out: 'on_sick_leave',
}

/**
 * Page-level "Print 201 Report" action — opens the portal chase-list PDF
 * (detachment-wide 201 file compliance) for the roster's detachment, with a
 * "Medical 201" PDF variant and a "Download Excel" workbook beside it. Rendered
 * exactly ONCE per page, in the header actions row alongside New Guard
 * Movement / New Guard Request / Export CSV — never per-section. The PDF
 * route (loadDetachmentDocRows) scopes by detachment_id only, so every
 * section's guards land in the same document; a per-section copy would just
 * be visual noise pointing at an identical file. No count gate either: a
 * fully-compliant detachment (zero expired/expiring) still renders a valid,
 * useful report ("as of today, nothing to chase") — the PDF itself prints
 * "None — all clear." rather than erroring on the empty case.
 */
function Print201ReportButton({ detachmentId }: { detachmentId: string }) {
  // Same variant/size as its "Export CSV" neighbour (RosterTable's header
  // actions row) — that button is still hand-rolled with these exact classes
  // (border-gray-300/bg-white/hover:bg-gray-50), which is what shadcn's
  // `outline` + `sm` renders to. asChild keeps this a real <a target="_blank">
  // rather than swallowing it into a <button>.
  return (
    <>
      {report201Links(detachmentId).map(({ label, Icon, link }) => (
        // Button asChild renders ONE element (the <a>) — the tap-target
        // constant goes on the <a>, so `Button` itself is the tap-ok'd half
        // of the pair (see lib/ui/tap-target.ts trap 3).
        // tap-ok: Button asChild collapses onto the <a> below — sizing lives there.
        <Button key={label} asChild variant="outline" size="sm">
          <a {...link} className={TAP_ALWAYS}>
            <Icon aria-hidden="true" />
            {label}
          </a>
        </Button>
      ))}
    </>
  )
}

/** The 201 file reports of one detachment: one list for the desktop buttons and the phone's "Export & print" menu. */
function report201Links(detachmentId: string) {
  const newTab = { target: '_blank', rel: 'noopener noreferrer' }
  return [
    {
      label: 'Print 201 Report',
      Icon: Printer,
      link: {
        href: `/dashboard/supervisors-portal/expiring-files/chase-list/pdf?det=${detachmentId}`,
        ...newTab,
        title: 'Open a printable 201 file compliance report for this detachment',
      },
    },
    // The same list filtered to APE + Chest PA (?types=).
    {
      label: 'Medical 201',
      Icon: Printer,
      link: {
        href: `/dashboard/supervisors-portal/expiring-files/chase-list/pdf?det=${detachmentId}&types=medical_cert,chest_xray`,
        ...newTab,
        title: "Printable chase list covering only APE and Chest PA — the medical officer's documents",
      },
    },
    // The Excel twin of "Print 201 Report" (same detachment, every document): a file download, so no new tab.
    {
      label: 'Download Excel',
      Icon: Download,
      link: {
        href: `/dashboard/supervisors-portal/expiring-files/chase-list/xlsx?det=${detachmentId}`,
        download: true,
        title: 'Download the 201 file chase list for this detachment as an Excel workbook',
      },
    },
  ]
}

export default function RosterTable({
  detachmentId, detachmentName, relieverRatio, guards, counts, onDutyCounts, effectiveIsAdmin, matrix,
  reportDate,
  combinedMode = false, combinedDetNames = null,
  detachmentOptions = [],
  scopeDetachmentId = null,
  canFileMovements = true,
  userId,
}: Props) {
  const quickFile = useQuickFile()
  // Add Call (and its Saving… label) keeps this shared transition; the delete-call-log dialog has its own.
  const [isPending, startTransition] = useTransition()
  const [deleteLogId, setDeleteLogId] = useState<string | null>(null)
  const [isDeletingLog, startDeleteLog] = useTransition()
  const [thirdDayGuard, setThirdDayGuard] = useState<GuardRow | null>(null)
  const [thirdDayLogs, setThirdDayLogs] = useState<any[]>([])
  // Full Request Back to Duty form (replaces the old lightweight inline form).
  // Opened from the 3rd-day modal's "Returning to duty?" section and from the
  // on-leave prompt. Renders the registry's RequestBackToDutyForm — same form
  // the admin queue uses — so the 4 screening criteria carry over from the
  // leave and the row routes through submitGuardMovement for admin approval.
  const [rbtdGuard, setRbtdGuard] = useState<GuardRow | null>(null)
  const [onLeavePromptGuard, setOnLeavePromptGuard] = useState<GuardRow | null>(null)
  // Table vs card rendering for the roster sections (user-toggleable).
  const [viewMode, setViewMode] = useRosterViewMode()
  // Card column count (1/2/3) — only visible in card view on desktop.
  const [cardColumns, setCardColumns] = useCardColumns('eaglewatch.roster.cardCols.v1')
  const [contactPopover, setContactPopover] = useState<{ guard: GuardRow } | null>(null)
  const [message, setMessage] = useState<string | null>(null)

  // Borrowed-OUT guards (home det here, lent elsewhere) carry status='borrowed'
  // (∈ ON_DUTY_SET) but are NOT manning a post here — they belong in Out Guards,
  // tagged "Borrowed out → {det}" by StatusCell. Excluded from On Duty so the
  // section's rows and count match the manpower card (which also excludes them).
  const onDutyGuards  = useMemo(() => guards.filter((g) => !g.borrowedOutToName && ON_DUTY_SET.has(g.effectiveStatus ?? g.status)), [guards])
  // The header count/incoming come from the page (onDutyCounts), not from these rows: the section LISTS everyone
  // holding an assignment order and every SA, but D3 counts an SA only at the main office.
  const onDutyCounted = onDutyCounts.onDuty
  const incomingCount = onDutyCounts.incoming
  const pendingGuards = useMemo(() => guards.filter((g) => NEW_GUARD_SET.has(g.status) || FOR_INTERVIEW_SET.has(g.status) || FOR_OJT_SET.has(g.status)), [guards])
  // Out Guards (temporarily out) bucket — any guard whose stored OR effective
  // status falls into OUT_TEMP_SET, PLUS borrowed-out guards (working at another
  // detachment). Effective status flips a stored leave-type to `awol_unverified`
  // when the leave is overdue (see page.tsx), so an overdue SL still buckets here
  // via `awol_unverified ∈ OUT_TEMP_SET`.
  const outGuards          = useMemo(() => guards.filter((g) => g.borrowedOutToName != null || OUT_TEMP_SET.has(g.effectiveStatus ?? g.status)), [guards])
  const permanentOutGuards = useMemo(() => guards.filter((g) => OUT_PERMANENT_SET.has(g.effectiveStatus ?? g.status)), [guards])
  const uncategorized = useMemo(
    () => guards.filter((g) => {
      if (g.borrowedOutToName != null) return false // bucketed into Out Guards above
      const s = g.effectiveStatus ?? g.status
      return !ON_DUTY_SET.has(s) && !NEW_GUARD_SET.has(s) && !FOR_INTERVIEW_SET.has(s) && !FOR_OJT_SET.has(s) && !OUT_TEMP_SET.has(s) && !OUT_PERMANENT_SET.has(s)
    }),
    [guards],
  )
  const guardIds = useMemo(() => guards.map((g) => g.id), [guards])
  // On Duty guards who still owe an arrival sound-off (pending/overdue) — drives
  // the glanceable "arrivals due" badge on the On Duty section header.
  const arrivalsDueCount = useMemo(() => onDutyGuards.filter(arrivalNeedsSoundoff).length, [onDutyGuards])

  // ONE clear timer for the flash message: a newer flash replaces the pending one, and it dies with the component.
  const flashTimer = useResetTimer()
  function flash(msg: string) {
    setMessage(msg)
    flashTimer.after(() => setMessage(null), 3000)
  }

  async function refresh3rdDayLogs(guardId: string) {
    const res = await list3rdDayLogs(guardId)
    if (res.ok) setThirdDayLogs(res.logs)
  }

  useEffect(() => {
    if (thirdDayGuard) {
      refresh3rdDayLogs(thirdDayGuard.id)
    } else {
      setThirdDayLogs([])
    }
  }, [thirdDayGuard])

  function on3rdDaySubmit(formData: FormData) {
    if (!thirdDayGuard) return
    formData.set('leaveType', STATUS_TO_LEAVE_TYPE[thirdDayGuard.status] ?? 'sick')
    startTransition(async () => {
      const res = await submit3rdDayUpdate(formData)
      if (res.ok) {
        flash('Call logged')
        const form = document.getElementById('third-day-form') as HTMLFormElement | null
        if (form) {
          const by = form.querySelector<HTMLInputElement>('[name="contactedBy"]'); if (by) by.value = ''
          const num = form.querySelector<HTMLInputElement>('[name="contactNumber"]'); if (num) num.value = ''
          const rem = form.querySelector<HTMLTextAreaElement>('[name="remarks"]'); if (rem) rem.value = ''
        }
        refresh3rdDayLogs(thirdDayGuard.id)
      } else flash(res.error ?? 'Failed')
    })
  }

  function onDelete3rdDayLog(id: string) {
    setDeleteLogId(id)
  }

  function runDelete3rdDayLog() {
    const id = deleteLogId
    if (!id) return
    const guardId = thirdDayGuard?.id ?? null
    startDeleteLog(async () => {
      try {
        const res = await delete3rdDayLog(id)
        if (!res.ok) {
          flash(res.error ?? 'Failed')
          return
        }
        flash('Call log deleted')
        if (guardId) refresh3rdDayLogs(guardId)
      } catch (e) {
        if (isNextRedirect(e)) return
        addBreadcrumbLazy('action.rejected', 'supervisor-roster:delete-call-log')
        flash(actionFailureText(e, maybeDoneText('Delete', 'deleted')))
        // The call itself rejected (network drop, deploy): the log may already be deleted. `thirdDayLogs` is a local
        // copy, so re-read it ONCE through the same loader the success path uses — a committed delete drops the
        // row, a delete that never arrived leaves it, and a failed re-read leaves the last confirmed list with the
        // sentence above.
        if (guardId) {
          try { await refresh3rdDayLogs(guardId) } catch { /* keep the last confirmed list */ }
        }
      } finally {
        setDeleteLogId(null)
      }
    })
  }

  // Mapper helpers — convert the roster's GuardRow to the shapes expected by
  // quickFile.open(). ModalGuard is the minimal identity the unified modal needs;
  // PreloadedGuard adds an optional display-only detachment_name so the guard
  // picker can render the label without a network call.
  function toModalGuard(g: GuardRow): ModalGuard {
    return {
      id: g.id,
      full_name: g.fullName,
      guard_code: g.guardCode ?? '',
      guard_position: g.position ?? '',
      detachment_id: g.detachmentId,
      photo_url: null,
    }
  }

  function toPreloadedGuard(g: GuardRow): PreloadedGuard {
    return {
      ...toModalGuard(g),
      detachment_name: g.detachmentName ?? null,
    }
  }

  // Resolved detachment options — always includes at least the primary detachment.
  const resolvedDetachmentOptions = detachmentOptions.length
    ? detachmentOptions
    : [{ id: detachmentId, name: detachmentName }]

  // Supervisor scope — scoped to this roster's detachments, with in-memory
  // guards preloaded so the picker needs no network call.
  const supervisorScope = {
    mode: 'scoped' as const,
    detachmentIds: resolvedDetachmentOptions.map((d) => d.id),
    guards: guards.map(toPreloadedGuard),
  }

  // Client-side CSV export of every guard currently on the roster (all
  // sections). Builds the sheet from the in-memory `guards` (no extra fetch) and
  // triggers a download.
  function exportCsv() {
    const csv = buildRosterCsv(guards)
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = rosterCsvFilename(detachmentName, reportDate)
    document.body.appendChild(a)
    a.click()
    a.remove()
    URL.revokeObjectURL(url)
  }

  return (
    <MovementAccessProvider value={canFileMovements}>
      <div className="max-w-full mx-auto px-3 sm:px-6 py-6 space-y-5">
        <RosterRealtime guardIds={guardIds} />
        <div className="border-b border-gray-200 pb-4 flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
          <div className="min-w-0">
            <h1 className="text-3xl md:text-4xl font-bold tracking-tight text-gray-900">{detachmentName}</h1>
            <p className="mt-1 text-sm font-medium uppercase tracking-wider text-blue-700">
              Manpower Roster{combinedMode ? ' · Combined View' : ''}
            </p>
            {combinedMode && combinedDetNames && combinedDetNames.length > 0 && (
              <p className="mt-1 text-sm text-gray-700">
                <span className="font-semibold">{combinedDetNames.length} detachment{combinedDetNames.length === 1 ? '' : 's'}:</span>{' '}
                {combinedDetNames.join(' · ')}
              </p>
            )}
            {!combinedMode && (
              <p className="mt-1 text-sm text-gray-600">
                Work-Rest Ratio — <span className="font-semibold text-gray-900">{relieverRatio ?? '—'}</span>
              </p>
            )}
          </div>
          {/* Top-of-page quick-file entry points, both available to supervisors +
              admins. Movement: admins open the full picker (any guard) via the
              unified QuickFileModal; supervisors pick from THIS roster's in-memory
              guards (their scope) — no network call needed.
              Request: unified QuickFileModal (kind:'request'). */}
          <div className="flex flex-wrap items-center gap-2 shrink-0">
            {canFileMovements && (
              <button
                type="button"
                onClick={() =>
                  quickFile.open({
                    kind: 'movement',
                    audience: effectiveIsAdmin ? 'admin' : 'supervisor',
                    scope: effectiveIsAdmin ? { mode: 'admin' } : supervisorScope,
                    detachments: resolvedDetachmentOptions,
                  })
                }
                className={`inline-flex items-center gap-1.5 rounded-md bg-blue-600 px-3 py-1.5 text-sm font-medium text-white shadow-sm hover:bg-blue-700 focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 focus-visible:ring-offset-2 ${TAP_ALWAYS}`}
              >
                <Plus className="h-4 w-4" aria-hidden="true" />
                New Guard Movement
              </button>
            )}
            <button
              type="button"
              onClick={() =>
                quickFile.open({
                  kind: 'request',
                  lockKind: !canFileMovements,
                  audience: effectiveIsAdmin ? 'admin' : 'supervisor',
                  scope: effectiveIsAdmin ? { mode: 'admin' } : supervisorScope,
                  detachments: resolvedDetachmentOptions,
                })
              }
              className={`inline-flex items-center gap-1.5 rounded-md bg-emerald-600 px-3 py-1.5 text-sm font-medium text-white shadow-sm hover:bg-emerald-700 focus:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500 focus-visible:ring-offset-2 ${TAP_ALWAYS}`}
            >
              <Plus className="h-4 w-4" aria-hidden="true" />
              New Guard Request
            </button>
            {/* From `md` up: a button each. A phone has one "Export & print" menu for them, unless Export CSV is
                the only one. */}
            <div className={scopeDetachmentId ? 'hidden md:contents' : 'contents'}>
              <button
                type="button"
                onClick={exportCsv}
                className={`inline-flex items-center gap-1.5 rounded-md border border-gray-300 bg-white px-3 py-1.5 text-sm font-medium text-gray-700 shadow-sm hover:bg-gray-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-gray-400 focus-visible:ring-offset-2 ${TAP_ALWAYS}`}
              >
                <Download className="h-4 w-4" aria-hidden="true" />
                Export CSV
              </button>
              {/* Single-detachment scope only — see scopeDetachmentId doc comment
                  on Props. Combined/multi-det view has no one detachment's report
                  to print. */}
              {scopeDetachmentId && <Print201ReportButton detachmentId={scopeDetachmentId} />}
            </div>
            {scopeDetachmentId && (
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button type="button" variant="outline" size="sm" className={`md:hidden ${TAP_ALWAYS}`}>
                    Export &amp; print
                    <ChevronDown aria-hidden="true" />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="start">
                  <DropdownMenuItem onSelect={exportCsv}>
                    <Download aria-hidden="true" />
                    Export CSV
                  </DropdownMenuItem>
                  {report201Links(scopeDetachmentId).map(({ label, Icon, link }) => (
                    <DropdownMenuItem key={label} asChild>
                      <a {...link} className={TAP_ALWAYS}>
                        <Icon aria-hidden="true" />
                        {label}
                      </a>
                    </DropdownMenuItem>
                  ))}
                </DropdownMenuContent>
              </DropdownMenu>
            )}
          </div>
        </div>

        <ManpowerSummaryStrip matrix={matrix} detachmentId={detachmentId} reportDate={reportDate} combinedMode={combinedMode} />

        {message && (
          <div className="rounded-md bg-blue-50 border border-blue-200 text-blue-800 text-sm px-4 py-2">
            {message}
          </div>
        )}

        {!!counts.statusMismatch && counts.statusMismatch > 0 && (
          <div className="rounded-md bg-amber-50 border border-amber-300 text-amber-900 text-sm px-4 py-2 flex items-start gap-2">
            <span aria-hidden>⚠</span>
            <span>
              <strong>{counts.statusMismatch}</strong>{' '}
              {counts.statusMismatch === 1 ? 'guard is' : 'guards are'} counted On Duty but
              {counts.statusMismatch === 1 ? ' has' : ' have'} an active leave / out movement on file —
              their status didn&apos;t update. Look for the{' '}
              <span className="font-medium">⚠ Active … on file</span> tag below and re-file
              (or re-acknowledge) the movement to correct it.
            </span>
          </div>
        )}

        {/* Table ⇄ Cards view toggle + Card columns control (cards only, desktop). */}
        <div className="flex items-center justify-end gap-2">
          {viewMode === 'cards' && (
            <CardColumnsControl value={cardColumns} onChange={setCardColumns} />
          )}
          <span className="text-xs font-medium text-gray-400">View</span>
          <div className="inline-flex rounded-md border border-gray-300 bg-white p-0.5">
            <button
              type="button"
              onClick={() => setViewMode('table')}
              aria-pressed={viewMode === 'table'}
              className={`inline-flex items-center gap-1 rounded px-2.5 py-1 text-xs font-medium transition-colors ${TAP_ALWAYS} ${viewMode === 'table' ? 'bg-blue-600 text-white' : 'text-gray-600 hover:bg-gray-50'}`}
            >
              <Table2 className="h-3.5 w-3.5" aria-hidden /> Table
            </button>
            <button
              type="button"
              onClick={() => setViewMode('cards')}
              aria-pressed={viewMode === 'cards'}
              className={`inline-flex items-center gap-1 rounded px-2.5 py-1 text-xs font-medium transition-colors ${TAP_ALWAYS} ${viewMode === 'cards' ? 'bg-blue-600 text-white' : 'text-gray-600 hover:bg-gray-50'}`}
            >
              <LayoutGrid className="h-3.5 w-3.5" aria-hidden /> Cards
            </button>
          </div>
        </div>

        <CollapsibleSection
          id="on-duty"
          title="On Duty Guards"
          count={onDutyCounted}
          rightSlot={(arrivalsDueCount > 0 || incomingCount > 0) ? (
            <span className="inline-flex items-center gap-2">
              {incomingCount > 0 && (
                <span
                  className="text-xs font-medium text-slate-500 normal-case tracking-normal"
                  title={`${incomingCount} guard${incomingCount === 1 ? '' : 's'} holding an issued assignment order, not on duty yet`}
                >
                  · incoming {incomingCount}
                </span>
              )}
              {arrivalsDueCount > 0 && (
                <span
                  className="inline-flex items-center gap-1 rounded-full bg-amber-100 px-2 py-0.5 text-xs font-semibold text-amber-800 normal-case tracking-normal"
                  title={`${arrivalsDueCount} on-duty guard${arrivalsDueCount === 1 ? '' : 's'} still ${arrivalsDueCount === 1 ? 'owes' : 'owe'} an arrival sound-off`}
                >
                  <TriangleAlert className="h-3.5 w-3.5" aria-hidden /> {arrivalsDueCount} arrival{arrivalsDueCount === 1 ? '' : 's'} due
                </span>
              )}
            </span>
          ) : undefined}
        >
          <OnDutySection  guards={onDutyGuards}
            openMovement={(g)=>quickFile.open({
              kind: 'movement',
              audience: effectiveIsAdmin ? 'admin' : 'supervisor',
              scope: effectiveIsAdmin ? { mode: 'admin' } : { mode: 'scoped', detachmentIds: [g.detachmentId] },
              guard: toModalGuard(g),
              detachment: { id: g.detachmentId, label: g.detachmentName ?? detachmentName },
              prefillType: SECTION_MOVEMENT_PREFILL.on_duty,
              detachments: resolvedDetachmentOptions,
            })}
            openRequest={(g)=>quickFile.open({
              kind: 'request',
              lockKind: !canFileMovements,
              audience: effectiveIsAdmin ? 'admin' : 'supervisor',
              scope: effectiveIsAdmin ? { mode: 'admin' } : { mode: 'scoped', detachmentIds: [g.detachmentId] },
              guard: toModalGuard(g),
              detachment: { id: g.detachmentId, label: g.detachmentName ?? detachmentName },
              detachments: resolvedDetachmentOptions,
            })}
            openContacts={(g)=>setContactPopover({guard:g})} isAdmin={effectiveIsAdmin} showDetachment={combinedMode} viewMode={viewMode} cardColumns={cardColumns} arrivalSoundoff />
        </CollapsibleSection>
        <CollapsibleSection id="out" title="Out Guards" count={outGuards.length}>
          <OnLeaveSection guards={outGuards}
            openMovement={(g)=>quickFile.open({
              kind: 'movement',
              audience: effectiveIsAdmin ? 'admin' : 'supervisor',
              scope: effectiveIsAdmin ? { mode: 'admin' } : { mode: 'scoped', detachmentIds: [g.detachmentId] },
              guard: toModalGuard(g),
              detachment: { id: g.detachmentId, label: g.detachmentName ?? detachmentName },
              prefillType: SECTION_MOVEMENT_PREFILL.on_leave,
              detachments: resolvedDetachmentOptions,
            })}
            openRequest={(g)=>quickFile.open({
              kind: 'request',
              lockKind: !canFileMovements,
              audience: effectiveIsAdmin ? 'admin' : 'supervisor',
              scope: effectiveIsAdmin ? { mode: 'admin' } : { mode: 'scoped', detachmentIds: [g.detachmentId] },
              guard: toModalGuard(g),
              detachment: { id: g.detachmentId, label: g.detachmentName ?? detachmentName },
              detachments: resolvedDetachmentOptions,
            })}
            openContacts={(g)=>setContactPopover({guard:g})} open3rdDay={(g)=>setThirdDayGuard(g)} isAdmin={effectiveIsAdmin} showDetachment={combinedMode} today={reportDate} viewMode={viewMode} cardColumns={cardColumns} emptyMessage="No guards currently out" />
        </CollapsibleSection>
        <CollapsibleSection id="pending" title="Pending Guards" count={pendingGuards.length}>
          <OnDutySection  guards={pendingGuards}
            openMovement={(g)=>quickFile.open({
              kind: 'movement',
              audience: effectiveIsAdmin ? 'admin' : 'supervisor',
              scope: effectiveIsAdmin ? { mode: 'admin' } : { mode: 'scoped', detachmentIds: [g.detachmentId] },
              guard: toModalGuard(g),
              detachment: { id: g.detachmentId, label: g.detachmentName ?? detachmentName },
              prefillType: SECTION_MOVEMENT_PREFILL.on_duty,
              detachments: resolvedDetachmentOptions,
            })}
            openRequest={(g)=>quickFile.open({
              kind: 'request',
              lockKind: !canFileMovements,
              audience: effectiveIsAdmin ? 'admin' : 'supervisor',
              scope: effectiveIsAdmin ? { mode: 'admin' } : { mode: 'scoped', detachmentIds: [g.detachmentId] },
              guard: toModalGuard(g),
              detachment: { id: g.detachmentId, label: g.detachmentName ?? detachmentName },
              detachments: resolvedDetachmentOptions,
            })}
            openContacts={(g)=>setContactPopover({guard:g})} isAdmin={effectiveIsAdmin} showDetachment={combinedMode} viewMode={viewMode} cardColumns={cardColumns} emptyMessage="No guards currently pending (new / for interview / OJT)" />
        </CollapsibleSection>
        <CollapsibleSection id="permanent-out" title="Permanent Out Guards" count={permanentOutGuards.length} defaultCollapsed>
          <OutSection     guards={permanentOutGuards}
            openMovement={(g)=>quickFile.open({
              kind: 'movement',
              audience: effectiveIsAdmin ? 'admin' : 'supervisor',
              scope: effectiveIsAdmin ? { mode: 'admin' } : { mode: 'scoped', detachmentIds: [g.detachmentId] },
              guard: toModalGuard(g),
              detachment: { id: g.detachmentId, label: g.detachmentName ?? detachmentName },
              prefillType: SECTION_MOVEMENT_PREFILL.out,
              detachments: resolvedDetachmentOptions,
            })}
            openRequest={(g)=>quickFile.open({
              kind: 'request',
              lockKind: !canFileMovements,
              audience: effectiveIsAdmin ? 'admin' : 'supervisor',
              scope: effectiveIsAdmin ? { mode: 'admin' } : { mode: 'scoped', detachmentIds: [g.detachmentId] },
              guard: toModalGuard(g),
              detachment: { id: g.detachmentId, label: g.detachmentName ?? detachmentName },
              detachments: resolvedDetachmentOptions,
            })}
            openContacts={(g)=>setContactPopover({guard:g})} showMovement={effectiveIsAdmin} isAdmin={effectiveIsAdmin} showDetachment={combinedMode} viewMode={viewMode} cardColumns={cardColumns} />
        </CollapsibleSection>
        {uncategorized.length > 0 && (
          <CollapsibleSection id="uncategorized" title="Other" count={uncategorized.length}>
            <OnDutySection guards={uncategorized}
              openMovement={(g)=>quickFile.open({
                kind: 'movement',
                audience: effectiveIsAdmin ? 'admin' : 'supervisor',
                scope: effectiveIsAdmin ? { mode: 'admin' } : { mode: 'scoped', detachmentIds: [g.detachmentId] },
                guard: toModalGuard(g),
                detachment: { id: g.detachmentId, label: g.detachmentName ?? detachmentName },
                prefillType: SECTION_MOVEMENT_PREFILL.on_duty,
                detachments: resolvedDetachmentOptions,
              })}
              openRequest={(g)=>quickFile.open({
                kind: 'request',
                lockKind: !canFileMovements,
                audience: effectiveIsAdmin ? 'admin' : 'supervisor',
                scope: effectiveIsAdmin ? { mode: 'admin' } : { mode: 'scoped', detachmentIds: [g.detachmentId] },
                guard: toModalGuard(g),
                detachment: { id: g.detachmentId, label: g.detachmentName ?? detachmentName },
                detachments: resolvedDetachmentOptions,
              })}
              openContacts={(g)=>setContactPopover({guard:g})} isAdmin={effectiveIsAdmin} showDetachment={combinedMode} viewMode={viewMode} cardColumns={cardColumns} />
          </CollapsibleSection>
        )}

        {thirdDayGuard && (
          <Modal title="3rd-Day Leave Update" guard={thirdDayGuard} onClose={() => setThirdDayGuard(null)}>
            <form action={on3rdDaySubmit} id="third-day-form" className="space-y-3">
              <input type="hidden" name="guardId" value={thirdDayGuard.id} />
              <label className="grid grid-cols-1 sm:grid-cols-[120px_1fr] items-center gap-1 sm:gap-3 text-sm">
                <span className="text-right font-semibold text-gray-800">Contacted by:</span>
                <input type="text" name="contactedBy" required className={`rounded border-gray-300 text-base md:text-sm ${TAP_ALWAYS}`} />
              </label>
              <label className="grid grid-cols-1 sm:grid-cols-[120px_1fr] items-center gap-1 sm:gap-3 text-sm">
                <span className="text-right font-semibold text-gray-800">Number:</span>
                <input type="tel" name="contactNumber" className={`rounded border-gray-300 text-base md:text-sm ${TAP_ALWAYS}`} />
              </label>
              <label className="grid grid-cols-1 sm:grid-cols-[120px_1fr] items-center gap-1 sm:gap-3 text-sm">
                <span className="text-right font-semibold text-gray-800">Date:</span>
                <input type="date" name="reportDate" required defaultValue={todayPHT()} className={`rounded border-gray-300 text-base md:text-sm ${TAP_ALWAYS}`} />
              </label>
              <label className="grid grid-cols-1 sm:grid-cols-[120px_1fr] items-start gap-1 sm:gap-3 text-sm">
                <span className="text-right font-semibold text-gray-800 pt-2">Remarks:</span>
                <Textarea name="remarks" className="rounded" />
              </label>
              <div className="flex items-center gap-2 pt-2">
                <button
                  type="submit"
                  disabled={isPending}
                  className={`inline-flex items-center gap-1 rounded-md px-4 py-1.5 text-sm font-semibold text-white bg-blue-600 hover:bg-blue-700 disabled:opacity-50 ${TAP_ALWAYS}`}
                >
                  + {isPending ? 'Saving…' : 'Add Call'}
                </button>
                <button
                  type="button"
                  onClick={() => setThirdDayGuard(null)}
                  className={`inline-flex items-center gap-1 rounded-md px-4 py-1.5 text-sm font-medium text-gray-700 border border-gray-300 bg-white hover:bg-gray-50 ${TAP_ALWAYS}`}
                >
                  ✕ Close
                </button>
              </div>
            </form>

            {canFileMovements && (
              <section className="mt-6 border-t border-gray-200 pt-4">
                <h4 className="text-sm font-semibold text-gray-800">Returning to duty?</h4>
                <p className="text-xs text-gray-500 mt-1">
                  File the full Request Back to Duty form — it carries over the 4 screening criteria from this leave, runs the policy checks, and routes to admin for approval.
                </p>
                <button
                  type="button"
                  onClick={() => { const g = thirdDayGuard; setThirdDayGuard(null); setRbtdGuard(g) }}
                  className={`mt-2 inline-flex items-center gap-1 text-sm rounded-md px-3 py-1.5 font-medium text-blue-700 border border-blue-300 bg-white hover:bg-blue-50 ${TAP_ALWAYS}`}
                >
                  + File Back-to-Duty request
                </button>
              </section>
            )}

            <section className="mt-6 border-t border-gray-200 pt-4">
              <h4 className="text-sm font-semibold text-gray-800 mb-2">
                Calls <span className="text-gray-400 font-normal">({thirdDayLogs.length})</span>
              </h4>
              {thirdDayLogs.length === 0 ? (
                <p className="text-sm text-gray-500 italic">No calls logged yet.</p>
              ) : (
                <div className="overflow-x-auto">
                  <table className="min-w-full text-xs">
                    <thead className="bg-gray-50 text-gray-500 uppercase tracking-wide">
                      <tr>
                        <th className="px-3 py-2 text-left">Date</th>
                        <th className="px-3 py-2 text-left">Contacted by</th>
                        <th className="px-3 py-2 text-left">Number</th>
                        <th className="px-3 py-2 text-left">Remarks</th>
                        <th className="px-3 py-2 text-right">Action</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-gray-100">
                      {thirdDayLogs.map((log: any) => (
                        <tr key={log.id}>
                          <td className="px-3 py-2 tabular-nums whitespace-nowrap">{log.report_date}</td>
                          <td className="px-3 py-2 whitespace-nowrap">{log.contacted_by}</td>
                          <td className="px-3 py-2 whitespace-nowrap">{log.contact_number ?? '—'}</td>
                          <td className="px-3 py-2 text-gray-700">{log.remarks ?? '—'}</td>
                          <td className="px-3 py-2 text-right whitespace-nowrap">
                            <button
                              type="button"
                              onClick={() => onDelete3rdDayLog(log.id)}
                              disabled={isPending || isDeletingLog}
                              className={`inline-flex items-center text-xs rounded-md px-2.5 py-1.5 font-medium text-white bg-red-600 hover:bg-red-700 disabled:opacity-50 ${TAP_ALWAYS}`}
                            >
                              Delete
                            </button>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </section>

            {/* Rendered inside the Modal's inner panel (its onClick stops propagation) so portal clicks
                never reach the backdrop's discard guard. */}
            <ConfirmActionDialog
              open={deleteLogId !== null}
              onOpenChange={(o) => { if (!o) setDeleteLogId(null) }}
              title="Delete this call log?"
              description="This cannot be undone."
              confirmLabel="Delete"
              pendingLabel="Deleting…"
              pending={isDeletingLog}
              onConfirm={runDelete3rdDayLog}
            />
          </Modal>
        )}

        {rbtdGuard && (
          <RequestBackToDutyForm
            guard={{
              id: rbtdGuard.id,
              full_name: rbtdGuard.fullName,
              guard_code: rbtdGuard.guardCode ?? '',
              guard_position: rbtdGuard.position ?? '',
              detachment_id: rbtdGuard.detachmentId || detachmentId,
            }}
            detachments={[{ id: rbtdGuard.detachmentId || detachmentId, name: rbtdGuard.detachmentName ?? detachmentName }]}
            audience="supervisor"
            userId={userId}
            onClose={() => setRbtdGuard(null)}
            onSubmit={async (fd) => {
              if (!fd.get('detachmentId')) fd.set('detachmentId', detachmentId)
              const { submitGuardMovement } = await import('./movement-actions')
              const res = await submitGuardMovement(fd)
              if (res.ok) { flash('Back-to-duty request submitted for review'); setRbtdGuard(null) }
              else flash(res.error ?? 'Failed')
              return res
            }}
          />
        )}

        {contactPopover && (
          <Modal title="Contact Numbers" guard={contactPopover.guard} onClose={() => setContactPopover(null)}>
            <ul className="space-y-1 text-sm">
              {contactPopover.guard.contactNumbers.map((n, i) => (
                <li key={i} className="font-mono text-gray-800 bg-gray-50 border border-gray-200 rounded px-3 py-1.5"><PhoneNumber value={n} /></li>
              ))}
            </ul>
            <div className="flex justify-end pt-3">
              <button type="button" onClick={() => setContactPopover(null)} className={`inline-flex items-center text-sm px-3 py-1.5 rounded border border-gray-300 bg-white hover:bg-gray-50 ${TAP_ALWAYS}`}>Close</button>
            </div>
          </Modal>
        )}

        <BackToTop />

        {onLeavePromptGuard && (
          <Modal title="Already On Leave" guard={onLeavePromptGuard} onClose={() => setOnLeavePromptGuard(null)}>
            <p className="text-sm text-gray-600">
              This guard is currently on <span className="font-medium">{onLeavePromptGuard.leaveType ?? 'leave'}</span>
              {onLeavePromptGuard.leaveEnd ? <> until <span className="font-medium">{onLeavePromptGuard.leaveEnd}</span></> : null}.
              File a 3rd-day leave update or a back-to-duty request.
            </p>
            <div className="flex justify-end gap-2 pt-4">
              <button
                type="button"
                onClick={() => setOnLeavePromptGuard(null)}
                className={`inline-flex items-center text-sm px-3 py-1.5 rounded border border-gray-300 bg-white hover:bg-gray-50 ${TAP_ALWAYS}`}
              >
                Cancel
              </button>
              {canFileMovements && (
                <button
                  type="button"
                  onClick={() => { const g = onLeavePromptGuard; setOnLeavePromptGuard(null); setRbtdGuard(g) }}
                  className={`inline-flex items-center text-sm px-3 py-1.5 rounded border border-blue-600 text-blue-700 bg-white hover:bg-blue-50 ${TAP_ALWAYS}`}
                >
                  Back to Duty
                </button>
              )}
              <button
                type="button"
                onClick={() => { const g = onLeavePromptGuard; setOnLeavePromptGuard(null); setThirdDayGuard(g) }}
                className={`inline-flex items-center text-sm px-4 py-1.5 rounded text-white bg-blue-600 hover:bg-blue-700 ${TAP_ALWAYS}`}
              >
                3rd Day Update
              </button>
            </div>
          </Modal>
        )}
      </div>
    </MovementAccessProvider>
  )
}

function Modal({ title, guard, children, onClose, wide }: {
  title: React.ReactNode
  /** When provided, the header renders the same guard block the quick-file
   *  panels use (avatar + bold name + code · detachment) with `title` as the
   *  small-caps label above it — so every guard-scoped popup reads the same. */
  guard?: GuardRow | null
  children: React.ReactNode
  onClose: () => void
  wide?: boolean
}) {
  const widthCls = wide ? 'max-w-xl' : 'max-w-md'
  // Esc / backdrop close with a discard guard, mirroring QuickFileModal: a
  // capture-phase listener flags the body dirty on the first real edit (only
  // the 3rd-day modal has inputs; the others never set it), so an accidental
  // Esc or backdrop click can't silently throw away a typed call log. The
  // explicit Close/Cancel buttons still call `onClose` directly.
  const dirtyRef = useRef(false)
  const markDirty = () => { dirtyRef.current = true }
  const [discardOpen, setDiscardOpen] = useState(false)
  const guardedClose = useCallback(() => {
    if (!dirtyRef.current) { onClose(); return }
    setDiscardOpen(true)
  }, [onClose])
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      // Yield to an open Radix dialog (the delete / discard prompts): it closes in a document CAPTURE
      // listener and preventDefaults, and React flushes that close before this bubble listener runs,
      // so the DOM query alone misses it — check both.
      if (e.defaultPrevented || document.querySelector('[role="dialog"][data-state="open"], [role="alertdialog"][data-state="open"]')) return
      guardedClose()
    }
    document.addEventListener('keydown', handler)
    return () => document.removeEventListener('keydown', handler)
  }, [guardedClose])
  return (
    // tap-ok: full-screen modal backdrop — its onClick is "tap anywhere outside
    // the dialog to dismiss", not a discrete control that needs a 44px target.
    <div className="fixed inset-0 z-50 bg-black/40 flex items-center justify-center p-4 overflow-y-auto" onClick={guardedClose}>
      <div
        className={`bg-white rounded-lg shadow-xl ${widthCls} w-full my-auto max-h-[95dvh] overflow-y-auto`}
        onClick={(e) => e.stopPropagation()}
        onChangeCapture={markDirty}
        onInputCapture={markDirty}
      >
        {guard ? (
          <div className="px-5 pt-5 pb-3 border-b border-gray-100">
            <div className="text-xs uppercase tracking-wide text-gray-500 font-medium mb-1">{title}</div>
            <div className="flex items-start gap-2.5">
              <GuardThumbnail id={guard.id} fullName={guard.fullName} size={36} />
              <div className="min-w-0">
                <h3 className="text-base font-semibold text-gray-900">{guard.fullName}</h3>
                <p className="text-xs text-gray-400 mt-0.5">
                  {[guard.guardCode, guard.detachmentName].filter(Boolean).join(' · ')}
                </p>
              </div>
            </div>
          </div>
        ) : (
          <h3 className="text-base font-semibold text-gray-900 px-5 pt-5">{title}</h3>
        )}
        <div className="px-5 py-4">{children}</div>
        {/* Inside the stopPropagation panel: portal events bubble through the React tree and must not hit the backdrop. */}
        <ConfirmActionDialog
          open={discardOpen}
          onOpenChange={setDiscardOpen}
          title="Discard your entries and close?"
          description="Your entries on this form will be lost."
          confirmLabel="Discard"
          onConfirm={() => { setDiscardOpen(false); onClose() }}
        />
      </div>
    </div>
  )
}

